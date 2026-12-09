/**
 * The markup of a project's Reports list and of one report's page (Crow Recurring Reports, task 9b).
 *
 * Every operator- or bot-written value goes through escapeHtml: a report's title, a pause reason, a
 * recipient's address, a block's settings and a run's error text are all data, never markup.
 *
 * The owner sees the buttons (Pause, Resume, Run now, Preview, Go live, the recipient decisions and
 * "Send to the rest") and the sections that carry addresses, steps and hosts. A live report whose saved
 * recipe is ahead of its live revision, or whose sources are not approved yet, also shows the PENDING
 * section above its controls (./data.js reads it from the report card's own view, reports/card-view.js):
 * what is waiting, each listed source's settings in full, an "Approve source" button for each one, and —
 * beside Preview — the go-live that publishes them.
 *
 * A reader's page is the reduced one: the report's name, its status chip, its next run, the last result
 * and the history rows (time, result word, trigger label, version number) — no button of any kind, no
 * pause reason, no error text, no address, no schedule input, no settings, recipe, step or host list, no
 * pending section, and no client script (the panel does not render one for them). The reduced data comes
 * from ./data.js, which does not read the fields that page may not show; a peer-signed call never reaches
 * this file at all (the panel's refusal).
 *
 * The page draws its own header, so the layout's title stays for screen readers only (the CSS makes it
 * visually hidden, never display:none).
 */
import { escapeHtml } from "../../shared/components.js";
import { fill, t } from "../../shared/i18n.js";
import { BUILDER_COPY, builderCopy } from "./builder-copy.js";
import { validTimeZone } from "../../../../shared/relative-dates.js";
import {
  DAY_OF_MONTH_MAX, SCHEDULE_DAYS, SCHEDULE_EVERY, cronToSchedule, scheduleToCron,
} from "../../../../shared/report-schedule.js";
import { describeCron } from "../../../../shared/schedule-words.js";

/** The status words a report may be in on this page. */
const REPORT_STATUSES = new Set(["draft", "live", "paused"]);

/** The result words one run may be shown with (a late run reads "late", whatever its status was). */
const RESULT_WORDS = new Set(["ok", "empty", "failed", "late", "queued", "running"]);

/** The states a recipient or a step row may be in. */
const STATES = new Set(["proposed", "approved", "refused", "revoked"]);

/** The delivery rules, comment tiers and comment visibilities a report may carry, in the order the
 *  settings form lists them. A DASHBOARD is one of them (`delivery-mode.js`): a report the owner opens and
 *  refreshes by hand, never scheduled and never emailed, so this page must know the word — an unknown mode
 *  falls back to the link-only rule (`deliveryWord`), which would show a dashboard as "Email with a link". */
const DELIVERY_ORDER = ["email_full", "email_link", "both", "crow_only", "dashboard"];
const DELIVERY_MODES = new Set(DELIVERY_ORDER);
const TIER_ORDER = ["a", "b", "c"];
const TIERS = new Set(TIER_ORDER);
const VISIBILITY_ORDER = ["own", "all"];
const VISIBILITIES = new Set(VISIBILITY_ORDER);

/** The run triggers a history row may name. */
const TRIGGERS = new Set(["preview", "schedule", "manual"]);

const statusWord = (status) => (REPORT_STATUSES.has(status) ? status : "draft");

const projectHref = (project) => `/dashboard/project/${encodeURIComponent(project.slug)}`;
const listHref = (project) => `${projectHref(project)}/reports`;
const reportHref = (project, report) => `${listHref(project)}/${encodeURIComponent(report.id)}`;

/** One chip: its class carries the word, so the CSS colours it without a second table. */
function chip(kind, word) {
  return `<span class="rp-chip rp-chip--${escapeHtml(kind)}">${escapeHtml(word)}</span>`;
}

/** A report's status chip. */
function statusChip(report, lang) {
  const word = statusWord(report.status);
  return chip(word, t(`projectReports.status.${word}`, lang));
}

/** A run's result chip: a late run reads "late", whatever its status was. */
function resultChip(run, lang) {
  const word = run.late ? "late" : (RESULT_WORDS.has(run.status) ? run.status : "failed");
  return chip(word, t(`projectReports.result.${word}`, lang));
}

/** A recipient's or a step's state chip. */
function stateChip(state, lang) {
  const word = STATES.has(state) ? state : "proposed";
  return chip(`state-${word}`, t(`projectReports.state.${word}`, lang));
}

/**
 * The word a report carries in its next-run place when it is not running a time: a live report whose
 * approval does not verify runs nothing, so it carries the same word a paused report does, and any other
 * report carries its own status word. One rule, for the list row and the page's schedule section alike.
 */
function notRunningWord(report) {
  return report.status === "live" ? "paused" : statusWord(report.status);
}

/** The status sentence a report that is not running carries in its next-run place. */
function notRunningLine(report, lang) {
  return escapeHtml(t(`projectReports.status.${notRunningWord(report)}`, lang));
}

/**
 * The sentence in the next-run place. A time is named only for a report that is live AND whose approval
 * verifies (`report.live`): a report whose seal no longer verifies runs nothing, so it carries the same
 * word a paused report does instead of a time nobody will see.
 */
function nextRunLine(report, lang) {
  if (report.status !== "live" || report.live !== true) return notRunningLine(report, lang);
  if (report.nextRunText) return escapeHtml(fill(t("projectReports.nextRun", lang), { when: report.nextRunText }));
  return escapeHtml(t("projectReports.noSchedule", lang));
}

/** The delivery word a report carries: one this page does not know is the link-only rule. */
const deliveryWord = (mode) => (DELIVERY_MODES.has(mode) ? mode : "email_link");

/** A comment tier's words; a missing tier is the report's own default. */
function tierText(tier, lang) {
  if (tier == null) return t("projectReports.tier.default", lang);
  const word = TIERS.has(tier) ? tier : "c";
  return t(`projectReports.tier.${word}`, lang);
}

/** The comment visibility a report carries: one this page does not know is "each person sees only
 *  their own". */
const visibilityWord = (value) => (VISIBILITIES.has(value) ? value : "own");

/** A button the page's client wires: action, the report it is about, and the words on it. A go-live
 *  button also carries `data-rp-sender`, the sender account id the page showed (the empty string when
 *  the report has none), which the client hands back with the go-live so the route can compare it with
 *  the row it reads. A recipient button may carry `data-rp-name`, the words a confirmation names that
 *  person by (the display name when the row has one, else the address). */
function actionButton(action, report, label, { run = null, recipient = null, sender = null, name = null } = {}) {
  const runAttr = run ? ` data-rp-run="${escapeHtml(run)}"` : "";
  const recipientAttr = recipient ? ` data-rp-recipient="${escapeHtml(recipient)}"` : "";
  const senderAttr = typeof sender === "string" ? ` data-rp-sender="${escapeHtml(sender)}"` : "";
  const nameAttr = typeof name === "string" ? ` data-rp-name="${escapeHtml(name)}"` : "";
  return `<button type="button" class="rp-btn" data-rp-action="${escapeHtml(action)}" data-rp-report="${escapeHtml(report.id)}"${runAttr}${recipientAttr}${senderAttr}${nameAttr}>${escapeHtml(label)}</button>`;
}

/** A link that looks like the buttons beside it. */
function actionLink(cls, href, label) {
  return `<a class="${cls}" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
}

/* ------------------------------------------------------------------------ the list */

/** One report's row on the list page. */
function reportRow(report, project, owner, lang) {
  const href = reportHref(project, report);
  // The pause reason is the owner's line: a reader gets no part of it on the list.
  const pause = owner && report.status === "paused" && report.pauseReason
    ? `<span class="rp-reason">${escapeHtml(report.pauseReason)}</span>`
    : "";
  const last = report.lastRun
    ? `<span class="rp-meta">${escapeHtml(t("projectReports.lastRun", lang))} ${resultChip(report.lastRun, lang)}${report.lastRun.endedText ? ` <span class="rp-when">${escapeHtml(report.lastRun.endedText)}</span>` : ""}</span>`
    : "";
  const count = owner && report.recipientCount != null
    ? `<span class="rp-meta">${escapeHtml(fill(t("projectReports.recipientCount", lang), { n: report.recipientCount }))}</span>`
    : "";
  const buttons = [];
  if (owner && report.status === "live") buttons.push(actionButton("pause", report, t("projectReports.pause", lang)));
  if (owner && report.status === "paused") buttons.push(actionButton("resume", report, t("projectReports.resume", lang)));
  if (owner && report.status === "live" && report.live) buttons.push(actionButton("run-now", report, t("projectReports.runNow", lang)));
  if (owner && report.latestRun && report.latestRun.href) {
    buttons.push(actionLink("rp-btn", report.latestRun.href, t("projectReports.openLatest", lang)));
  }
  buttons.push(actionLink("rp-btn", `${href}#history`, t("projectReports.history", lang)));
  return `<li class="rp-row">
      <div class="rp-row-text">
        <a class="rp-name" href="${escapeHtml(href)}">${escapeHtml(report.title)}</a>
        ${pause}
        <span class="rp-meta">${nextRunLine(report, lang)}</span>
        ${last}
        ${count}
      </div>
      ${statusChip(report, lang)}
      <div class="rp-actions">${buttons.join("")}</div>
    </li>`;
}


/** The "New report" form (owner only): a name and a pasted recipe. The client wires it; the owner API
 *  makes every decision. Closed until the owner opens it. */
function newReportForm(project, lang) {
  return `<details class="rp-new" data-rp-new-box>
      <summary class="rp-btn">${escapeHtml(t("projectReports.new.button", lang))}</summary>
      <form class="rp-form rp-new-form" method="post" data-rp-new>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.new.name", lang))}</span>
          <input class="rp-input" type="text" data-rp-new-name maxlength="200" autocomplete="off" required></label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.new.recipe", lang))}</span>
          <textarea class="rp-input rp-textarea" data-rp-new-recipe rows="10" spellcheck="false" autocomplete="off" required></textarea></label>
        <ul class="rp-errors" data-rp-new-errors></ul>
        <p class="rp-status" role="status" aria-live="polite" data-rp-new-status></p>
        <button type="submit" class="rp-btn">${escapeHtml(t("projectReports.new.create", lang))}</button>
      </form>
    </details>`;
}

/**
 * "Build it step by step": a name and one button. It creates an empty draft through the SAME create route
 * and opens its report page, where the builder is. No recipe is required, so a person who does not write
 * JSON has a way in; the pasted-recipe form above it is unchanged for the people who prefer it.
 */
function newReportBuilderForm(lang) {
  return `<details class="rp-new rp-build-new" data-rp-build-box>
      <summary class="rp-btn">${escapeHtml(builderCopy("reports.builder.build", lang))}</summary>
      <form class="rp-form rp-new-form" method="post" data-rp-build>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.new.name", lang))}</span>
          <input class="rp-input" type="text" data-rp-build-name maxlength="200" autocomplete="off" required></label>
        <p class="rp-status" role="status" aria-live="polite" data-rp-build-status></p>
        <button type="submit" class="rp-btn">${escapeHtml(builderCopy("reports.builder.build", lang))}</button>
      </form>
    </details>`;
}

/**
 * The list page's body.
 *
 * @param {{project: object, owner: boolean, reports: object[]}} view loadReportsList's answer
 * @param {string} lang
 */
export function projectReportsListHtml(view, lang = "en") {
  const { project, owner = false, reports = [] } = view;
  const rows = reports.map((report) => reportRow(report, project, owner, lang)).join("");
  const list = rows
    ? `<ul class="rp-list">${rows}</ul>`
    : `<p class="rp-empty">${escapeHtml(t("projectReports.empty", lang))}</p>`;
  const projectId = owner && Number.isSafeInteger(Number(project.id)) ? ` data-rp-project-id="${escapeHtml(String(project.id))}" data-rp-list-href="${escapeHtml(listHref(project))}"` : "";
  return `<div class="rp" data-rp data-rp-project-slug="${escapeHtml(project.slug)}"${projectId}>
    <p class="rp-back"><a class="rp-project" href="${escapeHtml(projectHref(project))}">${escapeHtml(fill(t("projectReports.back", lang), { project: project.name }))}</a></p>
    <p class="rp-title" aria-hidden="true">${escapeHtml(t("projectReports.pageTitle", lang))}</p>
    ${owner ? newReportForm(project, lang) : ""}
    ${owner ? newReportBuilderForm(lang) : ""}
    ${list}
    ${owner ? '<p class="rp-status" role="status" aria-live="polite" data-rp-status></p>' : ""}
  </div>`;
}

/* ------------------------------------------------------------------- the report page */

/**
 * The pending section, above the controls: what is saved and waiting for the owner's approval.
 *
 * ./data.js decides whether anything waits (`report.pending`, read from the report card's own view) and
 * hands over each waiting source's settings already flattened as the card prints them — `key: value`
 * pairs, never shortened and never cut — plus the `settingsHash` an approval is bound to. A source the
 * card could not carry in full (`truncated`) shows the card's own too-large line and offers no button:
 * a settings object too large to show is one the owner must not approve unseen. Every block id, type,
 * setting key and setting value is escaped here, exactly as everywhere else on this page.
 */
function pendingSection(report, owner, lang) {
  if (!owner) return "";
  const pending = report.pending;
  if (!pending) return "";
  const sources = Array.isArray(pending.sources) ? pending.sources : [];
  const blocks = sources.map((source) => {
    const settings = source.settings && source.settings.length
      ? `<ul class="rp-settings">${source.settings.map((pair) => `<li><span class="rp-setting-key">${escapeHtml(pair.key)}</span>: ${escapeHtml(pair.value)}</li>`).join("")}</ul>`
      : "";
    const body = source.truncated
      ? `<p class="rp-meta">${escapeHtml(t("reports.card.tooLarge", lang))}</p>`
      : `${settings}${sourceApproveButton(source, report, lang)}`;
    return `<li class="rp-block rp-source"><span class="rp-block-type">${escapeHtml(source.type || "?")}</span> <span class="rp-block-id">${escapeHtml(source.blockId || "?")}</span>${body}</li>`;
  }).join("");
  const list = blocks
    ? `<h3 class="rp-label">${escapeHtml(t("reports.card.sources", lang))}</h3><ul class="rp-list rp-blocks">${blocks}</ul>`
    : "";
  const preview = pending.previewCurrent
    ? ""
    : `<p class="rp-meta">${escapeHtml(t("reports.card.previewFirst", lang))}</p>`;
  return `<section class="rp-section rp-pending">
      <p class="rp-line" role="status">${escapeHtml(t("projectReports.pendingChange", lang))}</p>
      ${list}
      ${preview}
    </section>`;
}

/**
 * One waiting source's approval button: its block id, and the settings hash the card read carried, so
 * the owner API approves exactly the settings this page showed (a save in between is `source_changed`
 * and seals nothing). A source with no hash at all is one nothing can be approved against, so it gets
 * no button either.
 */
function sourceApproveButton(source, report, lang) {
  const hash = typeof source.settingsHash === "string" ? source.settingsHash : "";
  if (!hash) return "";
  return `<button type="button" class="rp-btn" data-rp-action="approve-source" data-rp-report="${escapeHtml(report.id)}" data-rp-block="${escapeHtml(source.blockId)}" data-rp-hash="${escapeHtml(hash)}">${escapeHtml(t("reports.card.approveSource", lang))}</button>`;
}

/** The pause banner: the row's own reason, above the controls, with the one button that follows it.
 *  A stale reason on a report that is not paused is not a banner. */
function pauseBanner(report, lang) {
  if (report.status !== "paused" || !report.pauseReason) return "";
  return `<div class="rp-banner" role="status">
      <p class="rp-banner-text">${escapeHtml(report.pauseReason)}</p>
      ${actionButton("go-live", report, t("projectReports.checkAndGoLive", lang), { sender: senderId(report) })}
      ${scheduleFirstLink(report, lang)}
    </div>`;
}

/**
 * What a go-live needs before it can be pressed: a schedule. Two reports are exempt, each for its own
 * reason: a DASHBOARD never has one (go-live skips that check for it), and a LIVE report always has one
 * already — go-live refuses `no_schedule`, and clearing it pauses the report — so the control of a live
 * report is never the one asking for it.
 */
function needsSchedule(report) {
  if (report.status === "live") return false;
  if (deliveryWord(report.deliveryMode) === "dashboard") return false;
  return !(report.schedule && report.schedule.cron);
}

/** The picker link a report with no schedule carries beside its go-live control, or "". */
function scheduleFirstLink(report, lang) {
  if (!needsSchedule(report)) return "";
  return `<a class="rp-btn rp-need-schedule" href="#schedule" data-rp-need-schedule="1">${escapeHtml(t("projectReports.schedule.first", lang))}</a>`;
}

/**
 * What the newest preview of the head revision says: an empty preview may still go live, and a failed one
 * says why (the run's own fixed reason, in the page's words) and points at the sources. Nothing here for
 * an ok preview, a preview of an older revision, or a preview that is still running.
 */
function previewNote(report, owner, lang) {
  if (!owner) return "";
  const preview = report.preview;
  if (preview && preview.status === "empty") {
    return `<div class="rp-note" role="status">${escapeHtml(t("projectReports.preview.empty", lang))}</div>`;
  }
  const failure = report.previewFailure;
  if (!failure) return "";
  const sentence = t(failure.code === "sources" ? "projectReports.preview.failedSources" : "projectReports.preview.failed", lang);
  const why = failure.text ? `<p class="rp-meta">${escapeHtml(failure.text)}</p>` : "";
  return `<div class="rp-note rp-note--error" role="status">
      <p class="rp-line">${escapeHtml(sentence)}</p>
      ${why}
      <a class="rp-btn" href="#recipe">${escapeHtml(t("projectReports.preview.checkSources", lang))}</a>
    </div>`;
}

/** The sender account id the page showed, as the go-live button carries it: the owner view's own field,
 *  and the empty string for a report with no sender (or for a view that carries none). */
function senderId(report) {
  return typeof report.senderAccountId === "string" ? report.senderAccountId : "";
}

/**
 * Pause or Resume, Run now, Preview, Go live, and who the report sends from.
 *
 * A go-live is offered to a draft, to a paused report that carries no reason (its banner has the one
 * "Check and go live again"), and to a LIVE report that has something waiting (./data.js's
 * `report.pending`): a live report whose saved recipe or sources are ahead of what it sends cannot be
 * published from anywhere else on this page, and until the owner approves them it keeps sending the
 * last version they did approve. A live, up-to-date report offers no go-live at all.
 */
function controls(report, owner, lang) {
  if (!owner) return "";
  const buttons = [];
  if (report.status === "live") buttons.push(actionButton("pause", report, t("projectReports.pause", lang)));
  if (report.status === "paused") buttons.push(actionButton("resume", report, t("projectReports.resume", lang)));
  if (report.status === "live" && report.live) buttons.push(actionButton("run-now", report, t("projectReports.runNow", lang)));
  buttons.push(actionButton("preview", report, t("projectReports.preview", lang)));
  const waiting = report.pending != null;
  if (report.status === "draft" || (report.status === "paused" && !report.pauseReason)
    || (report.status === "live" && waiting)) {
    buttons.push(actionButton("go-live", report, t("projectReports.goLive", lang), { sender: senderId(report) }));
    buttons.push(scheduleFirstLink(report, lang));
  }
  const sender = report.sender
    ? escapeHtml(fill(t("projectReports.sender", lang), { address: report.sender.address }))
    : escapeHtml(t("projectReports.sender.none", lang));
  return `<section class="rp-section rp-controls">
      <div class="rp-actions">${buttons.join("")}</div>
      <p class="rp-sender">${sender}</p>
    </section>
    ${owner ? choiceSection(report, lang) : ""}`;
}

/**
 * Where the go-live answer to a private map layer is shown (the API's 409 `private_layer_choice`): an empty
 * container the client fills with the warning, one checkbox per destination and its buttons. It renders
 * NOTHING on the server, so a page that never asks carries no dialog, and its content is DOM text only (the
 * layer titles are file text, never markup).
 */
function choiceSection(report, lang) {
  return `<section class="rp-section rp-private" data-rp-private hidden>
      <p class="rp-meta"><a class="rp-project" href="/dashboard/reports/${escapeHtml(report.id)}/private-layers">${escapeHtml(t("projectReports.privateLayers.pageHeading", lang))}</a></p>
    </section>`;
}

/**
 * The zones the picker offers, in the order it lists them: UTC first, then by the city each id names. A
 * city name is a proper noun, so it needs no translation; the id travels as the option's value.
 */
const ZONE_CHOICES = Object.freeze([
  "UTC",
  "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Toronto",
  "America/Mexico_City", "America/Bogota", "America/Sao_Paulo", "America/Argentina/Buenos_Aires",
  "Europe/London", "Europe/Dublin", "Europe/Lisbon", "Europe/Madrid", "Europe/Paris", "Europe/Berlin",
  "Europe/Rome", "Europe/Amsterdam", "Europe/Stockholm", "Europe/Warsaw", "Europe/Athens", "Europe/Istanbul",
  "Europe/Moscow", "Africa/Cairo", "Africa/Lagos", "Africa/Johannesburg", "Asia/Jerusalem", "Asia/Dubai",
  "Asia/Karachi", "Asia/Kolkata", "Asia/Dhaka", "Asia/Bangkok", "Asia/Shanghai", "Asia/Hong_Kong",
  "Asia/Singapore", "Asia/Tokyo", "Asia/Seoul", "Australia/Perth", "Australia/Adelaide", "Australia/Brisbane",
  "Australia/Sydney", "Pacific/Auckland",
]);

/** A zone id as the city a person reads: its last segment, with the underscores taken out. */
function zoneCity(id) {
  const parts = String(id).split("/");
  return String(parts[parts.length - 1] || id).replace(/_/g, " ");
}

/**
 * The zone menu: the known places, plus the schedule's own zone and the instance's when neither is in the
 * list (a zone the owner set elsewhere must always be visible and stay chosen). Only a zone this runtime
 * knows gets an option: a stored value that is not one is left to the Advanced text field to fix.
 */
function zoneMenu(current, instanceZone, lang) {
  const ids = ZONE_CHOICES.slice();
  for (const id of [validTimeZone(current), validTimeZone(instanceZone)]) {
    if (id && !ids.includes(id)) ids.push(id);
  }
  const rows = ids.map((id) => ({ id, city: zoneCity(id) }));
  rows.sort((a, b) => (a.id === "UTC" ? -1 : b.id === "UTC" ? 1 : 0) || a.city.localeCompare(b.city) || a.id.localeCompare(b.id));
  const chosen = validTimeZone(current) || validTimeZone(instanceZone) || "UTC";
  const options = rows
    .map((row) => `<option value="${escapeHtml(row.id)}"${row.id === chosen ? " selected" : ""}>${escapeHtml(row.city)}</option>`)
    .join("");
  return `<select class="rp-input" data-rp-tz-list aria-label="${escapeHtml(t("projectReports.schedule.tz", lang))}">${options}</select>`;
}

/**
 * The schedule: what it runs, in words and in the next three runs, then the picker that writes it.
 *
 * The picker offers the four shapes a person thinks in (every day, weekdays, every week on some days,
 * every month on a day) with a time and a zone from a list, and the two free-text fields live under
 * Advanced for a cron the picker cannot express — which the words line then calls "Custom schedule:",
 * exactly as the bot Schedule page calls it. The words and the next runs come from the stored cron, so
 * after a save the page says what was stored.
 *
 * A next-run time is named only for a report that is actually running (./data.js names one only for a live
 * report whose approval verifies), so its absence is not the same thing as having no schedule. With a
 * schedule row the section reads exactly what the list row reads beside it — the time, the word a report
 * that runs nothing carries ("Draft", "Paused"), or "No schedule yet." for a live report whose approval
 * verifies but whose window has passed (or whose row is switched off) — and only a report with no schedule
 * row at all reads "No schedule yet." for that reason alone.
 */
function scheduleSection(report, owner, lang) {
  if (!owner) return "";
  const schedule = report.schedule;
  const cron = schedule ? schedule.cron : "";
  const storedZone = schedule ? schedule.tz || "" : "";
  const instanceZone = typeof report.instanceZone === "string" ? report.instanceZone : "";
  const zone = validTimeZone(storedZone) || validTimeZone(instanceZone) || "UTC";
  const next = schedule
    ? nextRunLine(report, lang)
    : escapeHtml(t("projectReports.noSchedule", lang));

  // What the picker shows: the stored cron as its form, or the defaults a report with no schedule (or a
  // cron the picker cannot express) starts from. A cron the picker CANNOT express shows "Custom" with
  // Advanced open and that cron in the text field — never a form that would quietly rewrite it. The cron
  // field is the one source of truth the save reads, so a report with no schedule yet leaves the page
  // with a cron that already works.
  const structured = cron ? cronToSchedule(cron, zone) : null;
  const custom = Boolean(cron) && structured === null;
  const form = structured || { every: "day", time: "09:00", days: ["mon"], dayOfMonth: 1 };
  const chosenEvery = custom ? "custom" : form.every;
  const built = scheduleToCron({ ...form, tz: zone });
  const cronValue = cron || (built.ok ? built.cron : "");
  const words = cron
    ? (structured && describeCron(cron, lang)) || fill(t("projectReports.schedule.custom", lang), { cron })
    : "";
  const runs = Array.isArray(schedule && schedule.nextRuns) ? schedule.nextRuns : [];
  const wordLine = words ? `<p class="rp-when">${escapeHtml(words)}</p>` : "";
  const runList = cron
    ? `<p class="rp-meta">${escapeHtml(t("projectReports.schedule.nextRuns", lang))}</p>`
      + (runs.length
        ? `<ol class="rp-list rp-next-runs">${runs.map((run) => `<li class="rp-next-run"><time datetime="${escapeHtml(run.iso || "")}">${escapeHtml(run.text || "")}</time></li>`).join("")}</ol>`
        : `<p class="rp-meta">${escapeHtml(t("projectReports.schedule.noNextRuns", lang))}</p>`)
    : "";

  const every = SCHEDULE_EVERY.map((word) => `<option value="${word}"${chosenEvery === word ? " selected" : ""}>${escapeHtml(t(`projectReports.schedule.every.${word}`, lang))}</option>`).join("")
    + `<option value="custom"${chosenEvery === "custom" ? " selected" : ""}>${escapeHtml(t("projectReports.schedule.every.custom", lang))}</option>`;
  const days = Array.isArray(form.days) ? form.days : [];
  const dayBoxes = SCHEDULE_DAYS
    .map((day) => `<label class="rp-day"><input type="checkbox" data-rp-day="${day}"${days.includes(day) ? " checked" : ""}> ${escapeHtml(t(`projectReports.schedule.day.${day}`, lang))}</label>`)
    .join("");
  const dayOfMonth = Number.isInteger(form.dayOfMonth) ? form.dayOfMonth : 1;
  const time = typeof form.time === "string" && form.time ? form.time : "09:00";
  const liveWarning = report.status === "live"
    ? `<p class="rp-meta" data-rp-schedule-live>${escapeHtml(t("projectReports.schedule.liveWarning", lang))}</p>`
    : "";

  return `<section class="rp-section" id="schedule">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.schedule", lang))}</h3>
      <p class="rp-meta">${next}</p>
      ${wordLine}
      ${runList}
      <form class="rp-form" method="post" data-rp-schedule data-rp-report="${escapeHtml(report.id)}">
        <label class="rp-field"><span>${escapeHtml(t("projectReports.schedule.repeat", lang))}</span>
          <select class="rp-input" data-rp-every>${every}</select></label>
        <fieldset class="rp-field rp-days" data-rp-days${chosenEvery === "week" ? "" : " hidden"}>
          <legend>${escapeHtml(t("projectReports.schedule.days", lang))}</legend>
          ${dayBoxes}
        </fieldset>
        <label class="rp-field" data-rp-dom-row${chosenEvery === "month" ? "" : " hidden"}><span>${escapeHtml(t("projectReports.schedule.dayOfMonth", lang))}</span>
          <input class="rp-input" type="number" min="1" max="${DAY_OF_MONTH_MAX}" step="1" inputmode="numeric" data-rp-dom value="${escapeHtml(String(dayOfMonth))}">
          <span class="rp-meta">${escapeHtml(t("projectReports.schedule.dayOfMonthHint", lang))}</span></label>
        <label class="rp-field" data-rp-time-row${chosenEvery === "custom" ? " hidden" : ""}><span>${escapeHtml(t("projectReports.schedule.time", lang))}</span>
          <input class="rp-input" type="time" data-rp-time value="${escapeHtml(time)}"></label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.schedule.tz", lang))}</span>
          ${zoneMenu(storedZone, instanceZone, lang)}</label>
        <details class="rp-advanced" data-rp-advanced${chosenEvery === "custom" ? " open" : ""}>
          <summary class="rp-btn">${escapeHtml(t("projectReports.schedule.advanced", lang))}</summary>
          <label class="rp-field"><span>${escapeHtml(t("projectReports.schedule.cron", lang))}</span>
            <input class="rp-input" type="text" data-rp-cron value="${escapeHtml(cronValue)}" autocomplete="off" spellcheck="false"></label>
          <label class="rp-field"><span>${escapeHtml(t("projectReports.schedule.tzAdvanced", lang))}</span>
            <input class="rp-input" type="text" data-rp-tz value="${escapeHtml(storedZone || zone)}" autocomplete="off" spellcheck="false"></label>
        </details>
        ${liveWarning}
        <button type="submit" class="rp-btn">${escapeHtml(t("projectReports.schedule.save", lang))}</button>
        <p class="rp-status" role="status" aria-live="polite" data-rp-schedule-result></p>
      </form>
    </section>`;
}

/**
 * The Remove area, at the bottom of the owner's page. A live report cannot be removed (a report must not
 * vanish mid-run), so it shows the words instead of the button until it is paused.
 */
function removeSection(report, owner, lang) {
  if (!owner) return "";
  const live = report.status === "live";
  const action = live
    ? `<p class="rp-meta"><span class="rp-btn rp-btn--idle" aria-disabled="true">${escapeHtml(t("projectReports.delete.pauseFirst", lang))}</span></p>
      <p class="rp-meta">${escapeHtml(t("projectReports.delete.pauseFirstHint", lang))}</p>`
    : `<div class="rp-actions"><button type="button" class="rp-btn rp-btn--danger" data-rp-action="delete" data-rp-report="${escapeHtml(report.id)}" data-rp-title="${escapeHtml(report.title)}">${escapeHtml(t("projectReports.delete.button", lang))}</button></div>
      <p class="rp-status" role="status" aria-live="polite" data-rp-delete-status></p>`;
  return `<section class="rp-section" id="remove">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.remove", lang))}</h3>
      <p class="rp-meta">${escapeHtml(t("projectReports.delete.hint", lang))}</p>
      ${action}
    </section>`;
}

/**
 * How many recent runs keep comments open, as the page reads it. ./data.js already answers the
 * report's own `comment_window_runs`, defaulted to the same number when the column is empty; this falls
 * back to that number for a view a caller built by hand, so no page ever prints "{n}".
 */
const DEFAULT_COMMENT_WINDOW_RUNS = 4;

function commentWindowRunsOf(report) {
  const runs = Number(report.commentWindowRuns);
  return Number.isInteger(runs) && runs > 0 ? runs : DEFAULT_COMMENT_WINDOW_RUNS;
}

/* --------------------------------------------------------------- the settings form */

/** One <option> of a settings menu: the value a save writes, and the words a person reads. */
function settingOption(value, label, selected) {
  return `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(label)}</option>`;
}

/**
 * One setting's menu. `choices` is a list of [value, words] pairs, so a caller says the words the page
 * already carries and this says the markup; the choice whose value is `current` is the selected one.
 */
function settingSelect(setting, current, choices) {
  const options = choices.map(([value, label]) => settingOption(value, label, value === current)).join("");
  return `<select class="rp-input" data-rp-setting="${escapeHtml(setting)}" data-rp-current="${escapeHtml(current)}">${options}</select>`;
}

/**
 * The sending-account menu: the accounts that can send right now, then the report's own sender when it
 * is not one of them any more (a person must be able to see and change what the report sends from), and
 * "No sending account chosen yet." as the first choice when the report has no sender at all.
 */
function senderSelect(report, lang) {
  const current = senderId(report);
  const choices = [];
  const seen = new Set();
  if (!current) choices.push(["", t("projectReports.sender.none", lang)]);
  const options = Array.isArray(report.senderOptions) ? report.senderOptions : [];
  for (const option of options) {
    const id = option && typeof option.id === "string" ? option.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    choices.push([id, option.address ? String(option.address) : id]);
  }
  if (current && !seen.has(current)) {
    const address = report.sender && report.sender.address ? String(report.sender.address) : current;
    choices.push([current, address]);
  }
  return settingSelect("sender_account_id", current, choices);
}

/** The delivery menu. */
function deliverySelect(report, lang) {
  return settingSelect("delivery_mode", deliveryWord(report.deliveryMode),
    DELIVERY_ORDER.map((word) => [word, t(`projectReports.delivery.${word}`, lang)]));
}

/** The comment-tier menu: always the three tiers, a, b and c, and never an empty choice. The column is
 *  TEXT NOT NULL DEFAULT 'c', so a report always holds one of the three. A stored tier this page cannot use
 *  shows `c` selected: an empty or missing value is `c`, as in `commentTierOf` in
 *  `servers/gateway/reports/links.js`, and an unknown word also shows `c` here, which is this form's own
 *  choice (`commentTierOf` returns a non-empty unknown word unchanged). */
function tierSelect(report, lang) {
  const stored = report.commentTierDefault;
  const current = TIERS.has(stored) ? stored : "c";
  return settingSelect("comment_tier_default", current,
    TIER_ORDER.map((tier) => [tier, t(`projectReports.tier.${tier}`, lang)]));
}

/** The comment-visibility menu. */
function visibilitySelect(report, lang) {
  return settingSelect("comment_visibility", visibilityWord(report.commentVisibility),
    VISIBILITY_ORDER.map((word) => [word, t(`projectReports.visibility.${word}`, lang)]));
}

/** The AI commentary menu: "1" and "0", which is what the save writes. */
function aiSelect(report, lang) {
  return settingSelect("ai_commentary", report.aiCommentary ? "1" : "0", [
    ["1", t("projectReports.settings.on", lang)],
    ["0", t("projectReports.settings.off", lang)],
  ]);
}

/**
 * The comment window (6a C4): one sentence with the number box in the place the copy leaves for it. The
 * sentence is translated as a whole, so it is split on its one placeholder here and each part escaped. A
 * sentence that carries no placeholder is rendered as it is with the box after it, so the box is never
 * dropped.
 */
function windowField(report, lang) {
  const runs = commentWindowRunsOf(report);
  const sentence = t("projectReports.settings.commentWindow", lang);
  const parts = sentence.split("{n}");
  const input = `<input class="rp-input rp-input--inline" type="number" min="1" max="50" step="1" inputmode="numeric" data-rp-setting="comment_window_runs" data-rp-current="${escapeHtml(runs)}" value="${escapeHtml(runs)}">`;
  if (parts.length < 2) return `<span>${escapeHtml(sentence)}${input}</span>`;
  const head = escapeHtml(parts[0] || "");
  const tail = escapeHtml(parts.slice(1).join("{n}"));
  return `<span>${head}${input}${tail}</span>`;
}

/**
 * The settings the owner may change: the sending account, the delivery rule, the comment defaults, the
 * AI switch and how many recent runs keep comments open. One form and one Save; the three empty status
 * lines are where the client writes the answer (a bad number, a sender that cannot send, what the save
 * did). Everything here is the owner's: a reader gets no settings section at all.
 *
 * The comment-tier menu always offers exactly a, b and c (tierSelect), because `reports.comment_tier_default`
 * is TEXT NOT NULL DEFAULT 'c' and a report therefore always holds one of them; a stored value this page
 * cannot use shows `c` selected, where an empty or missing value is the column's own default and an unknown
 * word is this form's own choice.
 */
function settingsSection(report, owner, lang) {
  if (!owner) return "";
  const live = report.status === "live";
  const liveWarning = live
    ? `<p class="rp-meta" data-rp-settings-live>${escapeHtml(t("projectReports.settings.liveWarning", lang))}</p>`
    : "";
  return `<section class="rp-section" id="settings">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.settings", lang))}</h3>
      <form class="rp-form" method="post" data-rp-settings data-rp-report="${escapeHtml(report.id)}"${live ? ' data-rp-live="1"' : ""}>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.settings.senderLabel", lang))}</span>
          ${senderSelect(report, lang)}</label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.settings.delivery", lang))}</span>
          ${deliverySelect(report, lang)}</label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.settings.tier", lang))}</span>
          ${tierSelect(report, lang)}</label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.settings.visibility", lang))}</span>
          ${visibilitySelect(report, lang)}</label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.settings.ai", lang))}</span>
          ${aiSelect(report, lang)}</label>
        <label class="rp-field">${windowField(report, lang)}</label>
        <p class="rp-status rp-status--error" role="status" aria-live="polite" data-rp-window-error></p>
        ${liveWarning}
        <p class="rp-status rp-status--error" role="status" aria-live="polite" data-rp-settings-note></p>
        <button type="submit" class="rp-btn">${escapeHtml(t("projectReports.settings.save", lang))}</button>
        <p class="rp-status" role="status" aria-live="polite" data-rp-settings-result></p>
      </form>
    </section>`;
}

/**
 * One recipient: the address, its state, its tier and the decisions that fit its state. An approved
 * recipient has two: Revoke (the approval itself) and Revoke links (only the links already sent, which
 * leaves the approval in place so the next run mints new ones). The links button names the person as
 * the page knows them (the display name, else the address) for the confirmation the client asks first.
 */
function recipientRow(recipient, report, lang) {
  const actions = [];
  const name = recipient.displayName || recipient.address;
  if (recipient.state === "proposed") {
    actions.push(actionButton("approve", report, t("projectReports.recipients.approve", lang), { recipient: recipient.id }));
    actions.push(actionButton("refuse", report, t("projectReports.recipients.refuse", lang), { recipient: recipient.id }));
  } else if (recipient.state === "approved") {
    actions.push(actionButton("revoke", report, t("projectReports.recipients.revoke", lang), { recipient: recipient.id }));
    actions.push(actionButton("revoke-links", report, t("projectReports.recipients.revokeLinks", lang), { recipient: recipient.id, name }));
  }
  const tier = `<span class="rp-meta">${escapeHtml(tierText(recipient.tier, lang))}</span>`;
  return `<li class="rp-recipient">
      <span class="rp-recipient-address">${escapeHtml(recipient.address)}</span>
      ${stateChip(recipient.state, lang)}
      ${tier}
      <div class="rp-actions">${actions.join("")}</div>
    </li>`;
}

/** The recipient list, with the row the owner has not answered yet called out. */
function recipientsSection(report, owner, lang) {
  if (!owner) return "";
  const rows = (report.recipients || []).map((recipient) => recipientRow(recipient, report, lang)).join("");
  const pending = (report.recipients || []).some((recipient) => recipient.state === "proposed")
    ? `<p class="rp-meta">${escapeHtml(t("projectReports.recipients.pending", lang))}</p>`
    : "";
  const body = rows ? `<ul class="rp-list rp-recipients">${rows}</ul>` : `<p class="rp-meta">${escapeHtml(t("projectReports.recipients.empty", lang))}</p>`;
  const tierOptions = [["", t("projectReports.tier.default", lang)]]
    .concat(TIER_ORDER.map((tier) => [tier, t(`projectReports.tier.${tier}`, lang)]))
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join("");
  const addForm = `<form class="rp-form rp-add-recipient" method="post" data-rp-add-recipient data-rp-report="${escapeHtml(report.id)}">
        <label class="rp-field"><span>${escapeHtml(t("projectReports.recipients.address", lang))}</span>
          <input class="rp-input" type="email" data-rp-address maxlength="320" autocomplete="off" spellcheck="false" required></label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.recipients.name", lang))}</span>
          <input class="rp-input" type="text" data-rp-display-name maxlength="200" autocomplete="off"></label>
        <label class="rp-field"><span>${escapeHtml(t("projectReports.recipients.tier", lang))}</span>
          <select class="rp-input" data-rp-tier>${tierOptions}</select></label>
        <button type="submit" class="rp-btn">${escapeHtml(t("projectReports.recipients.add", lang))}</button>
      </form>
      <p class="rp-status" role="status" aria-live="polite" data-rp-add-status></p>`;
  return `<section class="rp-section" id="recipients">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.recipients", lang))}</h3>
      ${pending}
      ${body}
      ${addForm}
    </section>`;
}

/** The recipe as a read-only list: each block's type and id, and its settings as short text. */
function recipeSection(report, owner, lang) {
  if (!owner) return "";
  const blocks = report.recipe || [];
  const body = blocks.length
    ? `<ul class="rp-list rp-blocks">${blocks.map((block) => {
      const settings = block.settings.length
        ? `<ul class="rp-settings">${block.settings.map((pair) => `<li><span class="rp-setting-key">${escapeHtml(pair.key)}</span>: ${escapeHtml(pair.value)}</li>`).join("")}</ul>`
        : "";
      return `<li class="rp-block"><span class="rp-block-type">${escapeHtml(block.type || "?")}</span> <span class="rp-block-id">${escapeHtml(block.id || "?")}</span>${settings}</li>`;
    }).join("")}</ul>`
    : `<p class="rp-meta">${escapeHtml(t("projectReports.recipe.empty", lang))}</p>`;
  return `<section class="rp-section" id="recipe">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.recipe", lang))}</h3>
      ${body}
    </section>`;
}

/* ------------------------------------------------------------------- the builder (P2) */

/** How long one settings value may appear in a card summary. */
const BUILDER_VALUE_MAX = 120;

/**
 * Control, formatting, separator and invisible characters, made visible — the ONE display rule for a
 * value a bot wrote (`servers/shared/sync-outbox-review.js` states it; it is reproduced here, as the
 * operator modules it lives in drag host-only key code into a page's import graph). A plain space is a
 * space; everything else outside printable text becomes `\uXXXX`.
 */
const UNSAFE_CHARS = new RegExp(
  "(?![ ])[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Zs}\\u00ad\\u034f\\u180e]",
  "gu",
);

function visibleChar(ch) {
  const cp = ch.codePointAt(0);
  return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\u{${cp.toString(16)}}`;
}

/** One stored value as a person reads it: invisible characters made visible, nothing else touched. */
export function visibleText(value) {
  return String(value == null ? "" : value).replace(UNSAFE_CHARS, visibleChar);
}

/** A settings value as short text: a plain value as it is, anything else as its JSON, cut at the cap. */
function builderValue(value) {
  let out;
  try {
    out = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    out = "";
  }
  const flat = visibleText(out).replace(/\s+/g, " ").trim();
  return flat.length > BUILDER_VALUE_MAX ? `${flat.slice(0, BUILDER_VALUE_MAX)}…` : flat;
}

/** The label for one block type: its own key when the registry knows it, else the unknown-type word. */
function builderTypeLabel(type, known, lang) {
  const key = `reports.builder.type.${type}`;
  if (!known || !Object.hasOwn(BUILDER_COPY, key)) return builderCopy("reports.builder.type.unknown", lang);
  return builderCopy(key, lang);
}

/** The settings of one block as `key: value` lines, for a card's summary and for a diff side. */
function builderSettingLines(settings) {
  if (settings == null || typeof settings !== "object" || Array.isArray(settings)) return [];
  return Object.keys(settings).map((key) => ({ key, value: builderValue(settings[key]) }));
}

/**
 * One `key: value` line. THE DISPLAY RULE APPLIES TO THE KEY TOO: a key is a recipe value a bot wrote, so a
 * bidi override or a control character in it is made visible (`visibleText`) exactly as a value's is.
 */
function builderSettingLine(pair) {
  return `<li><span class="rp-setting-key">${escapeHtml(visibleText(pair.key))}</span>: ${escapeHtml(pair.value)}</li>`;
}

function builderSettingsList(settings) {
  const lines = builderSettingLines(settings);
  if (!lines.length) return "";
  return `<ul class="rp-settings">${lines.map(builderSettingLine).join("")}</ul>`;
}

/**
 * One choice menu, its own choice selected. A stored value outside the choices is not selectable: the
 * menu shows the first choice, and the field's own error is what tells the owner (the server decides).
 */
function builderChoiceInput(name, field, value, lang) {
  const chosen = field.choices.some((choice) => choice.value === value) ? value : field.choices[0].value;
  const options = field.choices
    .map((choice) => `<option value="${escapeHtml(choice.value)}"${choice.value === chosen ? " selected" : ""}>${escapeHtml(choice.label[lang] || choice.label.en || choice.value)}</option>`)
    .join("");
  return `<select class="rp-input" data-rp-b-field="${escapeHtml(name)}" data-rp-b-kind="choice">${options}</select>`;
}

/** One entry input of a list field, by what its entries are. */
function builderEntryInput(name, items, value, datalistId) {
  const attrs = `class="rp-input" data-rp-b-entry-input data-rp-b-field="${escapeHtml(name)}"`;
  const shown = typeof value === "string" ? value : (value == null ? "" : String(value));
  if (items.kind === "data_field" && datalistId) {
    return `<input ${attrs} type="text" list="${escapeHtml(datalistId)}" value="${escapeHtml(shown)}" autocomplete="off" spellcheck="false">`;
  }
  return `<input ${attrs} type="text" value="${escapeHtml(shown)}" autocomplete="off" spellcheck="false">`;
}

/**
 * One field's input, by its kind: a text box, a URL box (typed text, never a link), a whole or any
 * number, a choice menu, a field-from-the-data box with the preview's column names offered as suggestions
 * (a typed name is always accepted), or a list of entry rows.
 *
 * NOTHING HERE IS A LINK OR A HANDLER: every recipe value rides an escaped attribute, and every control is
 * wired by `client.js` through a data attribute (the dashboard CSP allows no inline script).
 */
function builderFieldInput(field, value, lang, datalistId) {
  const name = escapeHtml(field.name);
  const label = escapeHtml(field.label[lang] || field.label.en || field.name);
  const help = escapeHtml(field.help[lang] || field.help.en || "");
  const required = field.required ? ' data-rp-b-required="1"' : "";
  let input;
  if (field.kind === "choice") {
    input = builderChoiceInput(field.name, field, value, lang);
  } else if (field.kind === "number") {
    const min = field.min !== undefined ? ` min="${escapeHtml(String(field.min))}"` : "";
    const max = field.max !== undefined ? ` max="${escapeHtml(String(field.max))}"` : "";
    const step = field.integer ? ' step="1"' : "";
    const shown = typeof value === "number" && Number.isFinite(value) ? String(value) : "";
    input = `<input class="rp-input" type="number" inputmode="numeric" data-rp-b-field="${name}" data-rp-b-kind="number"${min}${max}${step}${required} value="${escapeHtml(shown)}">`;
  } else if (field.kind === "list") {
    const entries = Array.isArray(value) ? value : [];
    const rows = entries.map((entry) => `<li class="rp-b-entry" data-rp-b-entry>${builderEntryInput(field.name, field.items, entry, datalistId)}<button type="button" class="rp-btn rp-btn--small" data-rp-b-action="entry-remove" data-rp-b-field="${name}">${escapeHtml(builderCopy("reports.builder.entryRemove", lang))}</button></li>`).join("");
    input = `<ul class="rp-list rp-b-entries" data-rp-b-list="${name}" data-rp-b-items="${escapeHtml(field.items.kind)}">${rows}</ul>`
      + `<button type="button" class="rp-btn rp-btn--small" data-rp-b-action="entry-add" data-rp-b-field="${name}">${escapeHtml(builderCopy("reports.builder.entryAdd", lang))}</button>`;
  } else {
    const list = field.kind === "data_field" && datalistId ? ` list="${escapeHtml(datalistId)}"` : "";
    const type = field.kind === "url" ? "url" : "text";
    const shown = typeof value === "string" ? value : (value == null ? "" : String(value));
    input = `<input class="rp-input" type="${type}" data-rp-b-field="${name}" data-rp-b-kind="${escapeHtml(field.kind)}"${list}${required} value="${escapeHtml(shown)}" autocomplete="off" spellcheck="false">`;
  }
  return `<label class="rp-field"><span>${label}</span>${input}${help ? `<span class="rp-meta">${help}</span>` : ""}</label>`;
}

/** The datalist of column names a card's `data_field` inputs share, or "". */
function builderDatalist(index, fields) {
  const names = Array.isArray(fields) ? fields : [];
  if (!names.length) return "";
  const options = names.map((name) => `<option value="${escapeHtml(String(name))}"></option>`).join("");
  return `<datalist id="rp-b-fields-${escapeHtml(String(index))}">${options}</datalist>`;
}

/** One card's controls: edit/done, up, down, remove. A move past an end is not rendered. */
function builderCardControls(index, editable, first, last, lang) {
  const buttons = [];
  const attrsOf = (action) => `data-rp-b-action="${action}" data-rp-b-card="${escapeHtml(String(index))}"`;
  if (editable) {
    buttons.push(`<button type="button" class="rp-btn rp-btn--small" ${attrsOf("edit")}>${escapeHtml(builderCopy("reports.builder.edit", lang))}</button>`);
  }
  if (!first) buttons.push(`<button type="button" class="rp-btn rp-btn--small" ${attrsOf("up")}>${escapeHtml(builderCopy("reports.builder.up", lang))}</button>`);
  if (!last) buttons.push(`<button type="button" class="rp-btn rp-btn--small" ${attrsOf("down")}>${escapeHtml(builderCopy("reports.builder.down", lang))}</button>`);
  buttons.push(`<button type="button" class="rp-btn rp-btn--small rp-btn--danger" ${attrsOf("remove")}>${escapeHtml(builderCopy("reports.builder.remove", lang))}</button>`);
  return buttons.join("");
}

/**
 * Can a form edit this block? Its type must have a form, and every key in its settings must be a field that
 * form describes: a key it does not know (a chart's `spec`, a legacy `text` body, `tiles`) would be DROPPED by
 * the next save, so the card is read-only instead. `isFormEditable` in `reports/block-schema.js` is the same
 * rule on the server, and the page's client computes it from the same schema for a card it draws itself.
 */
function builderBlockEditable(block, schema) {
  if (schema == null || schema.advancedOnly !== false) return false;
  const settings = block != null && block.settings != null && typeof block.settings === "object"
    && !Array.isArray(block.settings)
    ? block.settings
    : {};
  const names = new Set((Array.isArray(schema.fields) ? schema.fields : []).map((field) => field.name));
  return Object.keys(settings).every((key) => names.has(key));
}

/**
 * One block as a card: its type and id, its settings as short text, its controls, and — for a block a form
 * can edit — its fields, closed until Edit is pressed.
 *
 * A block a form may NOT edit (an Advanced-only type, or one whose settings carry a key the schema does not
 * describe) is a read-only card: its settings are printed whole and the only offer is `Edit in Advanced`,
 * which opens the JSON under Advanced. A save never rebuilds such a block from inputs, so its settings ride
 * through untouched.
 */
function builderCard(block, index, schema, builder, lang, first, last) {
  const type = block != null && typeof block.type === "string" ? block.type : "";
  const id = block != null && typeof block.id === "string" ? block.id : "";
  const settings = block != null && typeof block.settings === "object" && !Array.isArray(block.settings)
    ? block.settings
    : {};
  const editable = builderBlockEditable(block, schema);
  const datalistId = builder.fields && builder.fields.length ? `rp-b-fields-${index}` : "";
  // A form block with no inputs (`ai_commentary`) says what it DOES, when the table carries a line for that
  // type (`reports.builder.cardText.<type>`); every other input-less card says it has nothing to set.
  const cardTextKey = `reports.builder.cardText.${type}`;
  const cardText = Object.hasOwn(BUILDER_COPY, cardTextKey) ? builderCopy(cardTextKey, lang) : "";
  const fields = editable && Array.isArray(schema.fields) && schema.fields.length
    ? `<div class="rp-b-fields" data-rp-b-fields hidden>${schema.fields.map((field) => builderFieldInput(field, settings[field.name], lang, datalistId)).join("")}${schema.oneOf ? `<p class="rp-meta">${escapeHtml(builderCopy("reports.builder.oneOf", lang))}</p>` : ""}</div>`
    : `<p class="rp-meta">${escapeHtml(cardText || builderCopy("reports.builder.noFormFields", lang))}</p>`;
  const readOnly = editable
    ? ""
    : `<button type="button" class="rp-btn rp-btn--small" data-rp-b-action="advanced" data-rp-b-card="${escapeHtml(String(index))}">${escapeHtml(builderCopy("reports.builder.readOnly", lang))}</button>`;
  const summary = builderSettingsList(settings) || `<p class="rp-meta">${escapeHtml(builderCopy("reports.builder.noSettings", lang))}</p>`;
  return `<li class="rp-block rp-b-card" data-rp-b-card="${escapeHtml(String(index))}" data-rp-b-type="${escapeHtml(type)}" data-rp-b-id="${escapeHtml(id)}"${editable ? "" : ' data-rp-b-readonly="1"'}>
      <div class="rp-b-head">
        <span class="rp-block-type">${escapeHtml(builderTypeLabel(type, schema != null, lang))}</span>
        <span class="rp-block-id">${escapeHtml(visibleText(id || "?"))}</span>
      </div>
      ${summary}
      <div class="rp-actions">${builderCardControls(index, editable, first, last, lang)}${readOnly}</div>
      ${fields}
      ${datalistId ? builderDatalist(index, builder.fields) : ""}
      <p class="rp-status rp-status--error" data-rp-b-error></p>
    </li>`;
}

/** The "Add a block" control of one group: one button per form block type that group holds. */
function builderAddBox(group, lang) {
  const types = Array.isArray(group.types) ? group.types : [];
  if (!types.length) return "";
  const buttons = types.map((type) => `<button type="button" class="rp-btn rp-btn--small" data-rp-b-action="add" data-rp-b-add="${escapeHtml(type)}">${escapeHtml(builderTypeLabel(type, true, lang))}</button>`).join("");
  return `<details class="rp-b-add"><summary class="rp-btn">${escapeHtml(builderCopy("reports.builder.add", lang))}</summary><div class="rp-actions">${buttons}</div></details>`;
}

/** One side of one diff entry: its `key: value` lines, each value at the page's display cap. */
function builderDiffSide(label, settings, lang) {
  const lines = builderSettingLines(settings);
  const body = lines.length
    ? `<ul class="rp-settings">${lines.map(builderSettingLine).join("")}</ul>`
    : `<p class="rp-meta">${escapeHtml(builderCopy("reports.builder.noSettings", lang))}</p>`;
  return `<div class="rp-b-side"><span class="rp-setting-label">${escapeHtml(label)}</span>${body}</div>`;
}

/**
 * The pending-change review: the SAME diff the Apply card in a Perch chat draws (`/card`'s `changes`, built
 * by `reports/recipe-diff.js`), with the two choices that exist for it — accept it (the one-tap Apply, bound
 * to the digest the diff was shown with) or start again from the last approved version. Rendered open when
 * the server already knows there is a change waiting, so the owner sees it before anything is saved.
 *
 * A diff the page cannot carry whole (unreadable or truncated) offers NO accept: a digest of a list nobody
 * saw is not a decision. "Start from the last approved version" STAYS offered in exactly that case — it is
 * the owner's way out of a diff no page can show, and the save that follows it is an explicit revert (the
 * sealed revision's own recipe), which the save gate accepts with no digest at all. It is offered only
 * when the builder carries that sealed recipe (`sealed`).
 */
function builderPending(pending, sealed, lang) {
  const changes = pending != null && Array.isArray(pending.changes) ? pending.changes : [];
  const unreadable = pending != null && pending.unreadable === true;
  const truncated = pending != null && pending.truncated === true;
  const noDecision = unreadable || truncated;
  const rows = changes.map((change) => {
    const type = change != null ? String(change.type || "") : "";
    const label = type === "recipe"
      ? builderCopy("reports.builder.change.recipe", lang)
      : type === "order"
        ? builderCopy("reports.builder.change.order", lang)
        : visibleText(`${change != null && change.blockId != null ? String(change.blockId) : ""} ${type}`.trim());
    const word = builderCopy(`reports.builder.change.${change != null ? String(change.change) : "changed"}`, lang);
    const before = builderDiffSide(builderCopy("reports.builder.before", lang), change != null ? change.before : null, lang);
    const after = builderDiffSide(builderCopy("reports.builder.after", lang), change != null ? change.after : null, lang);
    return `<li class="rp-block rp-b-change" data-rp-b-change data-rp-b-change-kind="${escapeHtml(change != null ? String(change.kind || "") : "")}">
        <span class="rp-b-change-label">${escapeHtml(label)}</span>
        <span class="rp-b-change-word" data-rp-b-change-word>${escapeHtml(word)}</span>
        ${before}
        ${after}
      </li>`;
  }).join("");
  const notice = unreadable
    ? `<p class="rp-meta">${escapeHtml(builderCopy("reports.builder.pending.unreadable", lang))}</p>`
    : truncated
      ? `<p class="rp-meta">${escapeHtml(builderCopy("reports.builder.pending.truncated", lang))}</p>`
      : "";
  const accept = noDecision
    ? ""
    : `<button type="button" class="rp-btn" data-rp-b-pending-action="accept">${escapeHtml(builderCopy("reports.builder.pending.accept", lang))}</button>`;
  const startSealed = sealed
    ? `<button type="button" class="rp-btn" data-rp-b-pending-action="start-sealed">${escapeHtml(builderCopy("reports.builder.pending.startSealed", lang))}</button>`
    : "";
  return `<section class="rp-section rp-b-pending" data-rp-b-pending${pending ? "" : " hidden"}>
      <p class="rp-line" role="status">${escapeHtml(builderCopy("reports.builder.pending.title", lang))}</p>
      ${notice}
      <ul class="rp-list" data-rp-b-changes>${rows}</ul>
      ${accept || startSealed ? `<div class="rp-actions" data-rp-b-pending-actions>${accept}${startSealed}</div>` : ""}
    </section>`;
}

/**
 * The builder: one column of block cards in the three groups (run order kept), "Add a block" per group, the
 * Save control, the pending-change review, and the recipe JSON under Advanced.
 *
 * A reader gets none of it (`owner` is the gate), and a view that carries no builder (a page built by hand,
 * or any reader's reduced read) draws none of it either, which keeps those pages exactly as they were.
 */
function builderSection(report, owner, lang) {
  if (!owner) return "";
  const builder = report.builder;
  if (builder == null || typeof builder !== "object") return "";
  const schemas = builder.schemas != null && typeof builder.schemas === "object" ? builder.schemas : {};
  const groups = Array.isArray(builder.groups) ? builder.groups : [];
  const blocks = builder.recipe != null && Array.isArray(builder.recipe.blocks) ? builder.recipe.blocks : [];
  const lastIndex = blocks.length - 1;
  const sections = groups.map((group) => {
    const cards = [];
    blocks.forEach((block, index) => {
      const type = block != null && typeof block.type === "string" ? block.type : "";
      const schema = Object.hasOwn(schemas, type) ? schemas[type] : null;
      const groupKey = schema != null ? schema.group : "data";
      if (groupKey !== group.key) return;
      cards.push(builderCard(block, index, schema, builder, lang, index === 0, index === lastIndex));
    });
    return `<div class="rp-section rp-b-group" data-rp-b-group="${escapeHtml(String(group.key))}">
        <h4 class="rp-label">${escapeHtml(builderCopy(`reports.builder.group.${group.key}`, lang))}</h4>
        <ul class="rp-list rp-b-cards" data-rp-b-cards="${escapeHtml(String(group.key))}">${cards.join("")}</ul>
        ${builderAddBox(group, lang)}
      </div>`;
  }).join("");
  const empty = blocks.length ? "" : `<p class="rp-meta" data-rp-b-empty>${escapeHtml(builderCopy("reports.builder.empty", lang))}</p>`;
  const json = JSON.stringify(builder.recipe == null ? { blocks: [] } : builder.recipe, null, 2);
  const rev = Number(builder.rev) || 0;
  return `<section class="rp-section rp-builder" id="recipe" data-rp-builder data-rp-b-builder-rev="${escapeHtml(String(rev))}">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.recipe", lang))}</h3>
      ${empty}
      ${sections}
      <ul class="rp-errors" data-rp-b-errors></ul>
      <div class="rp-actions"><button type="button" class="rp-btn" data-rp-b-action="save">${escapeHtml(builderCopy("reports.builder.save", lang))}</button></div>
      <p class="rp-status" role="status" aria-live="polite" data-rp-b-status></p>
      ${builderPending(builder.pending, builder.sealedRecipe != null && typeof builder.sealedRecipe === "object", lang)}
      <details class="rp-advanced rp-b-advanced"><summary class="rp-btn">${escapeHtml(builderCopy("reports.builder.advanced", lang))}</summary>
        <p class="rp-meta">${escapeHtml(builderCopy("reports.builder.advancedHint", lang))}</p>
        <label class="rp-field"><span class="rp-meta">${escapeHtml(builderCopy("reports.builder.advanced", lang))}</span>
          <textarea class="rp-input rp-textarea" data-rp-b-advanced rows="14" spellcheck="false" autocomplete="off">${escapeHtml(json)}</textarea></label>
      </details>
    </section>`;
}

/** The custom steps and the sites they may reach, each with its approval state. */
function stepsSection(report, owner, lang) {
  if (!owner) return "";
  const steps = report.steps || [];
  const hosts = report.hosts || [];
  const stepList = steps.length
    ? `<ul class="rp-list rp-steps">${steps.map((step) => `<li class="rp-step"><span class="rp-step-key">${escapeHtml(step.key)}</span> <span class="rp-meta">${escapeHtml(fill(t("projectReports.steps.rev", lang), { n: step.rev }))}</span> ${stateChip(step.state, lang)}</li>`).join("")}</ul>`
    : `<p class="rp-meta">${escapeHtml(t("projectReports.steps.empty", lang))}</p>`;
  const hostList = hosts.length
    ? `<ul class="rp-list rp-hosts">${hosts.map((host) => `<li class="rp-host"><span class="rp-host-name">${escapeHtml(host.host)}</span> ${stateChip(host.state, lang)}</li>`).join("")}</ul>`
    : `<p class="rp-meta">${escapeHtml(t("projectReports.hosts.empty", lang))}</p>`;
  return `<section class="rp-section" id="steps">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.steps", lang))}</h3>
      ${stepList}
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.hosts", lang))}</h3>
      ${hostList}
    </section>`;
}

/** The version cell of one history row: the run's version as a link, "expired", or a bare number.
 *  A reader's version carries neither a state nor a link (./data.js), so it is the number alone. */
function versionCell(version, lang) {
  if (!version) return "";
  const label = fill(t("projectReports.version.n", lang), { n: version.n });
  if (version.state === "expired") {
    return ` <span class="rp-version rp-version--expired">${escapeHtml(t("projectReports.version.expired", lang))}</span>`;
  }
  if (version.href) {
    return ` <a class="rp-version" href="${escapeHtml(version.href)}">${escapeHtml(label)}</a>`;
  }
  return ` <span class="rp-version">${escapeHtml(label)}</span>`;
}

/** The send log's counts for one run, as "{n} sent, {n} unknown". */
function sendsLine(sends, lang) {
  if (!sends) return "";
  const parts = [];
  if (sends.sent) parts.push(fill(t("projectReports.sends.sent", lang), { n: sends.sent }));
  if (sends.unknown) parts.push(fill(t("projectReports.sends.unknown", lang), { n: sends.unknown }));
  if (sends.failed) parts.push(fill(t("projectReports.sends.failed", lang), { n: sends.failed }));
  if (sends.pending) parts.push(fill(t("projectReports.sends.pending", lang), { n: sends.pending }));
  return parts.length ? `<span class="rp-sends">${escapeHtml(parts.join(", "))}</span>` : "";
}

/** One run of the history: the result word, the time, the trigger label, the version number, and —
 *  for the owner only — the error line, the send counts and the "Send to the rest" button. */
function runRow(run, report, owner, lang) {
  const trigger = TRIGGERS.has(run.trigger)
    ? `<span class="rp-trigger">${escapeHtml(t(`projectReports.trigger.${run.trigger}`, lang))}</span>`
    : "";
  const error = owner && run.errorText
    ? `<p class="rp-run-error">${escapeHtml(run.errorText)}</p>`
    : "";
  const sends = owner ? sendsLine(run.sends, lang) : "";
  const rest = owner && run.canSendRest
    ? actionButton("send-rest", report, t("projectReports.sendRest", lang), { run: run.id })
    : "";
  return `<li class="rp-run">
      <div class="rp-run-main">
        ${resultChip(run, lang)}
        <span class="rp-when">${escapeHtml(run.timeText || "")}</span>
        ${trigger}
        ${versionCell(run.version, lang)}
      </div>
      ${error}
      ${sends ? `<div class="rp-run-meta">${sends}</div>` : ""}
      ${rest ? `<div class="rp-actions">${rest}</div>` : ""}
    </li>`;
}

/** The run history, anchored so a list row's History link lands on it. */
function historySection(report, owner, lang) {
  const runs = report.runs || [];
  const body = runs.length
    ? `<ul class="rp-list rp-runs">${runs.map((run) => runRow(run, report, owner, lang)).join("")}</ul>`
    : `<p class="rp-meta">${escapeHtml(t("projectReports.history.empty", lang))}</p>`;
  return `<section class="rp-section" id="history">
      <h3 class="rp-label">${escapeHtml(t("projectReports.section.history", lang))}</h3>
      ${body}
    </section>`;
}

/**
 * The report page's body.
 *
 * @param {{project: object, owner: boolean, report: object}} view loadReportPage's answer
 * @param {string} lang
 */
export function projectReportPageHtml(view, lang = "en") {
  const { project, owner = false, report } = view;
  const preview = owner && report.preview && report.preview.runId
    ? ` data-rp-preview="${escapeHtml(report.preview.runId)}"`
    : "";
  // The newest preview of the head revision did not finish: the go-live press says that instead of
  // pretending there is no preview at all (and never starts a new one by itself).
  const previewFailed = owner && report.previewFailure ? ' data-rp-preview-failed="1"' : "";
  // Where the Remove area's delete goes back to, and where a reader's page is never sent.
  const listHrefAttr = owner ? ` data-rp-list-href="${escapeHtml(listHref(project))}"` : "";
  return `<div class="rp" data-rp data-rp-report-id="${escapeHtml(report.id)}" data-rp-project-slug="${escapeHtml(project.slug)}"${preview}${previewFailed}${listHrefAttr}>
    <p class="rp-back"><a class="rp-project" href="${escapeHtml(listHref(project))}">${escapeHtml(t("projectReports.backToReports", lang))}</a></p>
    <header class="rp-head">
      <p class="rp-title" aria-hidden="true">${escapeHtml(report.title)}</p>
      ${statusChip(report, lang)}
    </header>
    <p class="rp-next">${nextRunLine(report, lang)}</p>
    ${owner ? pauseBanner(report, lang) : ""}
    ${pendingSection(report, owner, lang)}
    ${previewNote(report, owner, lang)}
    ${controls(report, owner, lang)}
    ${scheduleSection(report, owner, lang)}
    ${settingsSection(report, owner, lang)}
    ${recipientsSection(report, owner, lang)}
    ${report.builder ? builderSection(report, owner, lang) : recipeSection(report, owner, lang)}
    ${stepsSection(report, owner, lang)}
    ${historySection(report, owner, lang)}
    ${removeSection(report, owner, lang)}
    ${owner ? '<p class="rp-status" role="status" aria-live="polite" data-rp-status></p>' : ""}
  </div>`;
}