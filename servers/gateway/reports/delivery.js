/**
 * Delivery: the one place a report's run becomes mail.
 *
 * `run.js` calls its injected `deliver(db, {report, run, live, status, artifactVersion, result})` once per
 * scheduled or manual run, with the finished run row, the verified live set and the run's own result. This
 * module is what that seam is wired to at boot (`makeDeliver`), and it is the ONLY importer of the
 * reports-only send door (`mail/reports-door.js`): nothing on a bot's side reaches a send, because a send
 * is reached only from a run this owner approved and the door takes a `report_sends` row id, never an
 * address.
 *
 * WHAT ONE CALL DOES, in order, and why the order matters:
 *
 *   1. A PREVIEW delivers nothing. It is not an approved run, it has no live set, and no recipient ever
 *      sees it: zero counts, no notice, no row.
 *   2. The OWNER'S NOTICE about this run is written BEFORE any mail, and whatever the delivery mode and
 *      whoever the recipients are: a failed run is `essential` and `high` (the owner asked to always
 *      hear that a report they approved did not run), an empty run is `essential` and `normal`, and any
 *      other run only when the report's notify-every-run switch is on, which is NOT essential. So a
 *      storage-nearly-full failure, whose error text the run engine recorded, reaches the owner even in
 *      `crow_only` mode and even with no recipients at all, and a notification type the owner switched
 *      off cannot swallow it.
 *   3. `crow_only` stops here: no email, and the counts are zero. A DASHBOARD stops at the same place, for
 *      the same reason (`delivery-mode.js`): it is opened by hand and goes to nobody. (`deliverPending`
 *      settles a run's `pending` rows `refused` for the same reason; see below.)
 *   4. The VERSION to pin is the run's own when it is one a recipient may be shown, else the newest
 *      version that is (`latestRecipientVersion`), and NEVER the artifact's `current_version`: a preview
 *      or an owner edit can sit at current, and a mail link is a promise about one version. The pin may
 *      be null (a failed run wrote no version).
 *   5. Each APPROVED recipient (state `approved` AND a seal that still verifies) gets at most one send
 *      row for this run. Its link comes from `links.js`, ASKED BEFORE THE CLAIM AND MINTED AFTER IT
 *      (see THE LINK'S OWN ORDER below): a recipient with no link kind, or with a link that is not an
 *      absolute http(s) URL, is SKIPPED with no row and no mail. A `sent`, `sending` or
 *      `unknown` row means this one is already spoken for, whatever else the log holds, so the recipient
 *      is SKIPPED and never mailed twice. Otherwise a `pending` row is REUSED: it is the row "Send to
 *      the rest" wrote, and the log often holds the `failed` or `refused` row of an attempt that did
 *      not go beside it. A recipient whose only rows are `failed` or `refused` is skipped too, because
 *      this run's next attempt is not this delivery's to write. A recipient with no row at all is
 *      written `pending` with the next attempt, exactly as `send-log.js` writes it, and the row id is
 *      read back: a lost insert race is a skip.
 *   6. The mail is built by `email/default-layout.js` (which owns the sanitiser, the honest line and the
 *      footer that cannot be removed) and handed to the door, which owns the claim, the recipient's seal
 *      check and the outcome. The map pictures, when there are any, are decided ONCE per run/delivery pass
 *      (`email/map-image.js` over the version's own manifest) and handed to the same two places: the
 *      layout places each by its marker (or writes it after the body), and the door carries the bytes of
 *      exactly the pictures the layout wrote as the mail's inline parts (the door's `inlineImages`), for
 *      exactly the mails the layout put a picture in. A throw from one recipient counts as `failed` for
 *      that recipient and never stops the others.
 *   7. A send that ended `sent` or `unknown` HOLDS the pinned version for `reports.link_days` (default
 *      180 days), through the artifacts store's `holdVersion`, so retention never deletes what a mail
 *      still points at. A hold that fails changes no count and is not thrown: the mail already went. A
 *      send that ended `failed` or `refused` REVOKES that row's link token instead (`links.js`
 *      `revokeLinkTokens`, which releases the link's own version hold too): a mail that did not go must
 *      not leave a working link behind, and the token is dead whether the recipient never saw it or saw
 *      it and the reader was refused. That sweep is best effort, like the hold: it never changes the
 *      outcome, and the token's expiry bounds it either way.
 *   8. If any send ended failed, unknown or refused, the owner gets ONE more essential notice with the
 *      counts, so a partly delivered run is never silent.
 *   9. A recipient skipped for want of a LINK (no link kind yet, or no dashboard base because this
 *      instance does not know an address a reader could open, so `links.js` answers null) was never
 *      attempted and owns no send row, so the owner gets ONE
 *      essential notice about it too: nothing was written anywhere else that says the mail did not go.
 *      That count is kept apart from the other skips: a recipient this run is already spoken for is not
 *      a miss and rings nothing.
 *  10. A recipient whose mail would take a PRIVATE MAP LAYER outside Crow, for a destination the owner has
 *      not released (`reports/private-release.js`; `email_full` when the mail carries the report body,
 *      `share_link` when the tier mints a public `/r/<token>`), is refused before the probe and owns no send
 *      row. The owner gets ONE notice: the approved sentence with the layer titles and those destinations,
 *      carrying the report id and nothing else, so it opens the report page and can never allow anything by
 *      itself. The judgement is made once per pass (`allowedDestinationsOf`) and only when the run's own
 *      answer says it drew a map at all.
 *
 * THE LINK'S OWN ORDER, and why: a link is first PROBED (`sendId: null`, which mints nothing), then the
 * send row is CLAIMED, and only then is the token MINTED for that row id. A public token is minted per
 * send row, so it cannot exist before the row, and asking first means a recipient this instance cannot
 * make a link for (a tier `a` or `b` recipient with no public origin configured, a tier `c` one with no
 * dashboard base) is skipped WITHOUT a row: nothing is claimed for a mail that has nowhere to point. A
 * mint that fails after the claim is the one case with a row and no mail: the row ends `failed` with the
 * short reason `link_mint_failed`, so it never stays `pending` (a later pass would mail it without a
 * token) and never reaches `sent` without one. The raw token exists only in the email body: it is never
 * stored, logged, put in a notice or returned by this module.
 *
 * A FAILED RUN WROTE NO VERSION, SO A TIER `a` OR `b` READER GETS NO LINK. That run's mail is the honest
 * line the layout writes for a failed run (`RUN_FAILED_FALLBACK_LINE`, or the recorded error text), which
 * is what a reader needs to hear, and there is no page behind it to open. The probe still runs first (with
 * no public origin that recipient is still skipped, exactly as before), but after the claim such a
 * recipient's mail is built WITHOUT a link and NO token is minted, so the row goes out as `sent` (or
 * `unknown`) like any other instead of settling `failed` / `link_mint_failed` for a mail nobody refused.
 * Only that one case is linkless: a run that DID write a version, and whose mint fails for any other
 * reason, still ends its row `failed` / `link_mint_failed` (below), because there a working link was owed
 * and could not be made.
 * *
 * HONEST RUNS: a failed or empty run still mails every approved recipient, with the honest line and the
 * link (and a failed run that wrote no version with the honest line alone; see A FAILED RUN WROTE NO
 * VERSION above). A failed run's email carries NOTHING ELSE (`document: null`): a half report is worse
 * than no report, and the reader is told what happened.
 * *
 * "SEND TO THE REST" ROWS ARE SENT BY `deliverPending`, NOT BY `deliver`: the owner's tap on a finished
 * report's send log writes `pending` rows for the recipients that run did not mail (`send-log.js`), and
 * `deliverPending(db, deps, {reportId, runId})` is the one function that sends exactly those rows. It
 * reads the run and the report, then VERIFIES THE RUN'S MAIL SEAL (`mail-seal.js`) before it builds
 * anything: the title, status, error text and late flag come from the sealed record, and the document
 * and allowed links from the sealed version only once their digests match, because every one of those
 * columns is in crow.db and a contained bot can write it. A run whose copy does not verify, or that ran
 * before the seal existed, mails nothing: its `pending` rows settle `refused` / `content_unverified` and
 * the owner gets one fixed notice telling them to run the report again. It makes NO row of its own; a recipient this run already `sent`, is `sending` or left `unknown` has its
 * `pending` row settled `refused` / `not_pending` instead. A row it cannot send at all settles too (see
 * `settlePendingRow`), so no row is left `pending` for ever by a tap. It writes no run-level notice,
 * because the run was announced when it happened, and it still writes the counts notice when a row did
 * not go. THE TRIGGER IS THE REPORTS SCHEDULER HOOK'S TICK
 * (`reports/schedule-hook.js`), which calls it for the pairs those rows name once they are past its
 * grace. A custom step's own email template is not replayed there, because the run-to-version row keeps
 * the document and the links and no template.
 *
 * THE MAP PICTURES are the version's own, never a re-render: on a FIRST send they come from the document
 * the run assembled (its assets) checked against the exact `files_json` the artifacts store handed back
 * from its own INSERT (`run.js` passes it down as the delivery payload's `filesJson`); on a RESEND they
 * come from the manifest the run's mail seal verified, each picture's bytes read out of the
 * content-addressed blob store at ITS OWN entry's key. Either way `emailImagesOf` re-hashes every picture
 * and compares it with that key, so a picture that no longer matches the manifest is left out of the mail
 * while the others still go: the mail carries the drawings that verify, and the fixed line in its text
 * half. It is decided once per delivery, in manifest order, at most `MAX_EMAIL_IMAGES` drawings and at most
 * `MAX_EMAIL_IMAGES_BYTES` together.
 *
 * NOTHING HERE THROWS OUT for a per-recipient problem, and every string this module stores or shows is
 * passed through `redactSecrets` first. The deps are the whole seam, and each falls back to the real thing
 * when absent: `sendMail` (the door), `adapterFor` (boot's mail adapter source), `approvals` (the seal
 * seed the recipient check reads), `notify` (`createNotification`), `holdVersion` (the artifacts store's
 * own), `linkFor` (`links.js`), `getRun` (`run.js`, read by `deliverPending`), `now`, `getSecrets`,
 * `localInstanceId`, `baseUrl` and `artifacts` (the bundle runtime a mint's version hold goes through,
 * threaded on to `linkFor` as its own `deps`).
 */
import { randomBytes } from "node:crypto";
import { createNotification } from "../../shared/notifications.js";
import { redactSecrets } from "../../shared/redact-secrets.js";
import { getSecretValues } from "../../shared/secret-values.js";
import { sendReportMail } from "../mail/reports-door.js";
import { listRecipients } from "./approvals.js";
import {
  isRecipientSafeVersion, latestRecipientVersion, loadArtifactsRuntime,
} from "./artifact-bridge.js";
import { defaultLayout } from "./email/default-layout.js";
import { emailImagesOf, mapImageEntries } from "./email/map-image.js";
import {
  PRIVATE_FULL_EMAIL, PRIVATE_LIST_UNUSABLE, PRIVATE_PUBLIC_TIER, privateCodeFor, privateListFault, privateViolation, reportIsPrivate,
} from "./private-only.js";
import { PRIVATE_LAYER } from "./private-layers.js";
import {
  DEST_EMAIL_FULL, DEST_SHARE_LINK, privateLayerGap, runRecipeRevision, runReleaseRefusal,
} from "./private-release.js";
import {
  noticeBudget, privateLayersNoticeText, recordPrivateLayerAsk,
} from "./private-layer-notices.js";
import {
  DASHBOARD_BASE_UNSET_TITLE, dashboardBaseUnsetBody, EMAILS_SKIPPED_BODY, PRIVATE_LAYERS_NOTICE_TITLE,
  RESEND_UNVERIFIED_BODY, SEAL_FAILED_BODY, SEAL_FAILED_TITLE, SEAL_INCONSISTENT_BODY, emailsNotSentNotice,
  emailsSkippedNotice, runEmptyNotice, runFailedNotice, runReadyNotice,
} from "./email/copy.js";
import {
  DASHBOARD_TIER, commentTierOf, isAbsoluteHttpUrl, linkFor, reportPagePath, revokeLinkTokens,
} from "./links.js";
import { SENDABLE_RUN_STATUSES } from "./send-log.js";
import { getRun } from "./run.js";
import {
  MAIL_SEAL_REFUSED, NOT_REQUESTED, consumeTapEntryDetailed, tapEntryMatches, tappedRowIds, verifyRunMail,
} from "./mail-seal.js";
import { getReport } from "./store.js";
import { isDashboardMode } from "./delivery-mode.js";
import { countsText } from "./send-sweep.js";

/** What one send row's status may be, as this module counts it. */
export const DELIVERY_OUTCOMES = Object.freeze(["sent", "refused", "failed", "unknown"]);

/**
 * A row in one of these states is this run's own answer for that recipient: the mail went (`sent`), is in
 * hand (`sending`), may have gone (`unknown`), or the attempt was refused or failed. None of them makes a
 * delivery write a second attempt, and a `pending` row written beside one is still the row that goes (see
 * `claimSendRow`). The three that mean "already spoken for" are `BLOCKING_SEND_STATUSES`.
 */
export const SETTLED_SEND_STATUSES = Object.freeze(["sent", "sending", "unknown", "refused", "failed"]);

/**
 * A row in one of these states means this recipient's mail for this run is already spoken for: it went,
 * it is in hand, or nobody knows. Nothing is ever sent beside one, even when a `pending` row exists.
 */
export const BLOCKING_SEND_STATUSES = Object.freeze(["sent", "sending", "unknown"]);

/** The `dashboard_settings` key holding how long a mailed version is held, in days. */
export const LINK_DAYS_KEY = "reports.link_days";

/** How long a version is held when the setting is absent or not a usable number. */
export const DEFAULT_LINK_DAYS = 180;

/** The longest report title a notice carries (it is untrusted text). */
export const NOTICE_TITLE_MAX = 80;

/** The longest failure text a notice body carries. */
export const NOTICE_BODY_MAX = 300;

const DAY_MS = 86_400_000;

/** Control characters, `\n` and `\t` kept: whitespace is collapsed where one line is wanted. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function fail(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  if (detail) err.detail = detail;
  return err;
}

function zeroCounts() {
  return { sent: 0, refused: 0, failed: 0, unknown: 0, skipped: 0 };
}

/** One line: control characters dropped, every run of whitespace made one space. */
function oneLine(value) {
  return text(value).replace(CONTROL, "").replace(/\s+/g, " ").trim();
}

/** At most `max` characters, never splitting a surrogate pair. */
function bound(value, max) {
  const source = text(value);
  if (source.length <= max) return source;
  let end = max;
  const code = source.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return source.slice(0, end);
}

/** The report's title as a notice may carry it: one line, no control characters, bounded. */
function noticeTitleOf(report) {
  const flat = oneLine(report == null ? "" : report.title);
  return bound(flat, NOTICE_TITLE_MAX).trim() || "This report";
}

function defaultGetSecrets() {
  try {
    return getSecretValues();
  } catch {
    return [];
  }
}

function secretsOf(deps) {
  try {
    const values = deps.getSecrets();
    return Array.isArray(values) ? values : [];
  } catch {
    return [];
  }
}

/**
 * The artifacts store's own `holdVersion`, resolved lazily: the Artifacts bundle is installed at runtime,
 * so this module never imports it. A runtime that carries no `holdVersion` throws here, and `deliver`'s
 * caller swallows that: a hold is the mail's promise, but a version already sent is not unmailed by a
 * bundle too old to hold it.
 */
async function defaultHoldVersion(db, deps, args) {
  const runtime = await loadArtifactsRuntime(deps == null ? {} : deps);
  return runtime.store.holdVersion(db, args);
}

/** The deps with every member present; a member that is absent falls back to the real thing. */
function resolveDeps(db, deps) {
  const given = deps == null ? {} : deps;
  const fn = (key, fallback) => (typeof given[key] === "function" ? given[key] : fallback);
  return {
    sendMail: fn("sendMail", sendReportMail),
    adapterFor: typeof given.adapterFor === "function" ? given.adapterFor : null,
    approvals: given.approvals == null ? {} : given.approvals,
    notify: fn("notify", createNotification),
    holdVersion: fn("holdVersion", (args) => defaultHoldVersion(db, given, args)),
    linkFor: fn("linkFor", linkFor),
    // The bundle runtime `links.js` needs for a mint's version hold (and the release of a replaced one).
    // It is not used here: it rides along on the deps object `linkFor` is handed.
    artifacts: given.artifacts,
    getRun: fn("getRun", getRun),
    now: fn("now", Date.now),
    getSecrets: fn("getSecrets", defaultGetSecrets),
    localInstanceId: given.localInstanceId,
    baseUrl: typeof given.baseUrl === "string" ? given.baseUrl : null,
  };
}

/** How many days a mailed version is held, from the setting, else the default. Never throws. */
async function linkDaysOf(db) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT value FROM dashboard_settings WHERE key = ?",
      args: [LINK_DAYS_KEY],
    });
    const raw = text(rows[0]?.value).trim();
    const value = raw ? Number(raw) : NaN;
    if (Number.isFinite(value) && value > 0) return value;
  } catch {
    // A setting that cannot be read is the default, never a failed delivery.
  }
  return DEFAULT_LINK_DAYS;
}

/**
 * The version this delivery pins and holds: the run's own when it is one a recipient may be shown,
 * otherwise the newest version that is. Never the artifact's `current_version` (see the module comment).
 * A read that fails answers null: nothing is held, and nothing is mailed differently.
 */
async function pinVersion(db, artifactId, artifactVersion) {
  if (typeof artifactId !== "string" || !artifactId) return null;
  const asked = Number(artifactVersion);
  try {
    if (Number.isInteger(asked) && asked > 0 && (await isRecipientSafeVersion(db, artifactId, asked))) {
      return asked;
    }
    return await latestRecipientVersion(db, artifactId);
  } catch {
    return null;
  }
}

/** Is the report's notify-every-run switch on? The column is 0/1, and a caller's boolean counts too. */
function notifiesEveryRun(report) {
  const raw = report == null ? 0 : report.notify_every_run;
  return raw === true || Number(raw) === 1;
}

/** The failure text a notice body carries: one line, redacted, bounded, or null when it is empty. */
function failureBody(errorText, secrets) {
  const flat = oneLine(redactSecrets(text(errorText), secrets));
  const bounded = bound(flat, NOTICE_BODY_MAX).trim();
  return bounded || null;
}

/**
 * The owner's notice for this run, as `createNotification` takes it, or null when this run says nothing
 * (a finished run on a report whose notify-every-run switch is off).
 */
function runNoticeOf(report, run, status, title, secrets) {
  if (status === "failed") {
    const errorText = run == null ? null : (run.errorText ?? run.error_text);
    return {
      title: runFailedNotice(title),
      priority: "high",
      essential: true,
      body: failureBody(errorText, secrets),
    };
  }
  if (status === "empty") {
    return { title: runEmptyNotice(title), priority: "normal", essential: true, body: null };
  }
  if (!notifiesEveryRun(report)) return null;
  return { title: runReadyNotice(title), priority: "normal", essential: false, body: null };
}

/** Write one notice; a notice that cannot be written is never a failed run. */
async function ring(db, deps, notice) {
  if (notice == null) return;
  try {
    await deps.notify(db, {
      type: "reports",
      source: "reports",
      essential: notice.essential === true,
      priority: notice.priority,
      title: notice.title,
      body: notice.body ?? null,
      action_url: notice.action_url ?? null,
      metadata: notice.metadata ?? null,
    });
  } catch {
    // The bell is the owner's convenience; the rows are the record.
  }
}

/** The fixed reason a send row settles with when its run's mail seal could not be written. */
export const SEAL_FAILED_REASON = "seal_failed";
/** The back-off of a tap entry whose consume could not be written, per row, in this process. */
const CONSUME_BACKOFF_MS = 60 * 1000;
const CONSUME_BACKOFF_MAX_MS = 60 * 60 * 1000;
const CONSUME_BACKOFF_MAX_KEYS = 10000;
const consumeBackoff = new Map();
/** A run whose seal names no project while its report has one: nothing is mailed. */
export const SEAL_INCONSISTENT_REASON = "seal_inconsistent";

let dashboardUnsetRung = false;

/**
 * Tell the owner, once per gateway process, that report mail is going out without a dashboard link and
 * what to run to add it. Rung only after such a mail actually went.
 */
async function ringDashboardUnsetOnce(db, d, fault) {
  if (dashboardUnsetRung) return;
  dashboardUnsetRung = true;
  await ring(db, d, {
    title: DASHBOARD_BASE_UNSET_TITLE,
    body: dashboardBaseUnsetBody(fault),
    priority: "high",
    essential: true,
    metadata: { reason: "dashboard_base_unset", fault: fault ?? "missing" },
  });
}

/** Test seam: let the next linkless tier `c` mail ring again. */
export function resetDashboardUnsetNotice() {
  dashboardUnsetRung = false;
}

/**
 * The private-reports-only re-check, made at every send (a project may have become private since the
 * report went live). Answers null for a report that is not private, `{items}` (what its mail may carry:
 * titles and severity) for a private one whose settings are allowed, and `{refused: code}` when its
 * mode or any recipient's tier is not allowed, which sends nothing.
 */
async function privateGateOf(db, d, report, recipients, items) {
  if (!(await reportIsPrivate(db, report))) return null;
  // Only recipients the send loop would mail (approved AND verified): an unsealed row a bot inserted
  // cannot block a private report's sends.
  const code = privateViolation(
    report, recipients.filter((r) => r != null && r.state === "approved" && r.verified === true),
  );
  if (code) return { refused: privateCodeFor(code) };
  return { items: Array.isArray(items) ? items : [] };
}

const PRIVATE_REFUSAL_BODY = Object.freeze({
  [PRIVATE_LIST_UNUSABLE]: "The private-reports list is unusable, so every project is treated as private. Nothing was sent. Fix the list with the owner command, then run again.",
  private_project_full_email: "This project allows private reports only, and this report is set to email its content. Nothing was sent. Change it to email a link.",
  private_project_public_tier: "This project allows private reports only, and a recipient is set to open the report outside Crow. Nothing was sent. Set every recipient to open it inside Crow.",
});

/**
 * The destinations ONE recipient's mail reaches: the report body when the mail carries it (`email_full`,
 * `both`), and the public page when the recipient's tier mints a `/r/<token>` link (`a` or `b`). A tier `c`
 * recipient's link opens this instance's own dashboard, which mints nothing outside Crow.
 *
 * @param {object} report the report row the delivery judged (its mode is the verified live set's)
 * @param {object} recipient one recipient row
 * @returns {string[]}
 */
function privateDestinationsOf(report, recipient) {
  const mode = text(report == null ? "" : report.delivery_mode).trim();
  const reached = [];
  // `crow_only` and `dashboard` mail nobody (`delivery-mode.js`), so nothing they carry leaves Crow.
  if (mode !== "email_full" && mode !== "both" && mode !== "email_link") return reached;
  if (mode === "email_full" || mode === "both") reached.push(DEST_EMAIL_FULL);
  if (commentTierOf(report, recipient) !== DASHBOARD_TIER) reached.push(DEST_SHARE_LINK);
  return reached;
}

/**
 * The destinations one run may reach as it stands: `email_full` and/or `share_link`, each one INCLUDED only
 * when `runReleaseRefusal` does not refuse it (the run drew no private layer, or the owner released exactly
 * what it drew for that destination at its recipe revision). Asked once per delivery pass, so a run of two
 * hundred recipients costs two judgements rather than four hundred.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<Set<string>>}
 */
async function allowedDestinationsOf(db, { reportId, runId }) {
  const allowed = new Set();
  for (const destination of [DEST_EMAIL_FULL, DEST_SHARE_LINK]) {
    const refused = await runReleaseRefusal(db, { reportId, runId, destination });
    if (!refused) allowed.add(destination);
  }
  return allowed;
}

/**
 * The owner's ONE notice for a run whose private map layers are not allowed where its mail would take them:
 * the report id and nothing else, so it opens the report page (where the owner chooses) and never carries a
 * button that would allow anything by itself. The body is the approved sentence (EN on the wire, translated
 * by the page for its own language), with the layer titles the receipts give.
 *
 * @param {object} db
 * @param {object} d the resolved deps
 * @param {object} report
 * @param {object} run
 * @param {string} actionUrl the report's own page
 * @param {string} title the report's title, as a notice may carry it
 * @param {string[]} destinations the destinations that are not allowed
 */
async function ringPrivateLayersNotice(db, d, report, run, actionUrl, title, destinations) {
  if (!Array.isArray(destinations) || !destinations.length) return;
  let layers = [];
  try {
    const gap = await privateLayerGap(db, {
      report, runId: text(run == null ? "" : run.id), destinations,
    });
    layers = gap.layers.map((layer) => ({ id: layer.id, title: oneLine(layer.title) || oneLine(layer.id) }))
      .filter((layer) => layer.id);
  } catch {
    layers = [];
  }
  const runId = text(run == null ? "" : run.id) || null;
  const recipeRev = await runRecipeRevision(db, { reportId: report.id, runId });
  // ONE notice per destination, capped by the host ledger (at most once per (report, destination, recipe
  // revision) per 24 h, never crow.db): a retried delivery cannot ring the bell in a loop. The ask itself is
  // recorded either way, so the owner's page still offers the yes.
  for (const destination of destinations) {
    await recordPrivateLayerAsk({
      reportId: text(report.id), destination, runId, recipeRev,
      layerIds: layers.map((layer) => layer.id),
    });
    if (!(await noticeBudget({ reportId: text(report.id), destination, recipeRev }))) continue;
    await ring(db, d, {
      title: PRIVATE_LAYERS_NOTICE_TITLE,
      body: privateLayersNoticeText({
        title, layers: layers.map((layer) => layer.title), destinations: [destination], lang: "en",
      }),
      priority: "high",
      essential: true,
      action_url: actionUrl,
      // ONLY the report: this notice may open the report, never allow anything by itself.
      metadata: { reportId: text(report.id), reason: PRIVATE_LAYER },
    });
  }
}

/** The owner's failed-run notice for a refused private send. */
async function ringPrivateRefusal(db, d, report, run, title, actionUrl, code) {
  await ring(db, d, {
    title: runFailedNotice(title),
    body: PRIVATE_REFUSAL_BODY[code] || PRIVATE_REFUSAL_BODY[PRIVATE_FULL_EMAIL],
    priority: "high",
    essential: true,
    action_url: actionUrl,
    metadata: { reportId: text(report.id), runId: text(run == null ? "" : run.id) || null, reason: code },
  });
}

/** This run's send rows for one recipient, oldest attempt first. */
async function sendRowsFor(db, runId, recipientId) {
  const { rows } = await db.execute({
    sql: `SELECT id, status, attempt FROM report_sends
           WHERE run_id = ? AND recipient_id = ? ORDER BY attempt ASC`,
    args: [runId, recipientId],
  });
  return rows;
}

/**
 * The one `pending` send row this recipient's mail for this run goes through, or null when this run and
 * this recipient are already spoken for (or an insert race lost).
 *
 * A `sent`, `sending` or `unknown` row is the answer "never again": nothing is sent beside it, even when
 * a `pending` row was written next to it. Otherwise a `pending` row WINS and is answered as it is: it is
 * the row "Send to the rest" wrote, and the log often holds the `failed` or `refused` row of an attempt
 * that did not go beside it. A run whose only rows for this recipient are `failed` or `refused` is not
 * retried here: this delivery writes no new attempt next to a settled one.
 *
 * A new row is written exactly the way `send-log.js` writes "Send to the rest": `pending`, the next
 * attempt, the account the report sends from, one clock for both timestamps, and `INSERT OR IGNORE` so
 * the unique (run, recipient, attempt) index settles two overlapping deliveries. Only a row this call
 * wrote (and read back as still `pending`) is answered.
 */
async function claimSendRow(db, { report, run, recipient, now }) {
  const runId = text(run == null ? "" : run.id);
  const recipientId = text(recipient == null ? "" : recipient.id);
  if (!runId || !recipientId) return null;
  const existing = await sendRowsFor(db, runId, recipientId);
  let pendingId = null;
  let highest = 0;
  for (const row of existing) {
    const attempt = Number(row.attempt);
    if (Number.isFinite(attempt) && attempt > highest) highest = attempt;
    const status = text(row.status);
    if (BLOCKING_SEND_STATUSES.includes(status)) return null;
    if (status === "pending") pendingId = text(row.id);
  }
  if (pendingId) return pendingId;
  // Only `failed` and `refused` rows are left: this attempt is not ours to write.
  if (existing.length) return null;

  const id = `rsd-${randomBytes(8).toString("hex")}`;
  const accountId = text(report == null ? "" : report.sender_account_id) || null;
  const at = Number(now);
  let wrote = false;
  try {
    const inserted = await db.execute({
      sql: `INSERT OR IGNORE INTO report_sends
              (id, run_id, report_id, recipient_id, attempt, account_id, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      args: [id, runId, text(report.id), recipientId, highest + 1, accountId, at, at],
    });
    wrote = Number(inserted?.rowsAffected ?? 0) === 1;
  } catch {
    wrote = false;
  }
  if (!wrote) return null;
  const { rows } = await db.execute({
    sql: "SELECT id, status FROM report_sends WHERE id = ?",
    args: [id],
  });
  const stored = rows[0];
  return stored && text(stored.status) === "pending" ? text(stored.id) : null;
}

/**
 * Every picture this delivery's mails may carry, verified against the version's own manifest, in manifest
 * order (empty when there is none).
 *
 * `document` is the document the mail is built from: the run's own result on a first send (its assets are
 * the bytes the block rendered), the SEALED document on a resend (markdown only, no assets). `filesJson`
 * is the manifest the artifacts store returned from its own INSERT on a first send, and the one the mail
 * seal verified on a resend — never a re-read of the row.
 *
 * A first send is judged with the bytes in hand. A resend reads EVERY candidate picture from the
 * content-addressed store at its own manifest entry's key, and `emailImagesOf` still hashes what it got:
 * a blob that changed under its key, a missing blob, a store that cannot be loaded or a picture over the
 * cap leaves THAT picture out and the others still go.
 *
 * @param {object} db
 * @param {object} d the resolved deps (`artifacts` is the runtime a resend reads blobs through)
 * @param {{document: object|null, filesJson: string|null}} input
 * @returns {Promise<{cid: string, png: Buffer, alt: string, path: string, group: string|null}[]>}
 *   never rejects
 */
async function mailImagesOf(db, d, { document, filesJson }) {
  if (document == null || typeof document !== "object" || typeof filesJson !== "string") return [];
  if (Array.isArray(document.assets) && document.assets.length) {
    return emailImagesOf(document, filesJson);
  }
  const entries = mapImageEntries(filesJson);
  if (!entries.length) return [];
  let rt;
  try {
    rt = await loadArtifactsRuntime({ artifacts: d.artifacts, db });
  } catch {
    return [];
  }
  // Each picture's bytes come from ITS OWN sealed key; one that cannot be read is simply not carried (the
  // manifest still names it, so its absence is the same answer as bytes that do not match it).
  const assets = [];
  for (const entry of entries) {
    try {
      const stored = await rt.blobs.get(entry.key);
      if (stored == null) continue;
      const png = Buffer.isBuffer(stored) ? stored : Buffer.from(stored);
      assets.push({ path: entry.path, contentType: entry.contentType, base64: png.toString("base64") });
    } catch {
      // A store that refuses one key answers for that picture only.
    }
  }
  if (!assets.length) return [];
  return emailImagesOf({
    markdown: typeof document.markdown === "string" ? document.markdown : "",
    assets,
  }, filesJson);
}

/**
 * One recipient's mail, built and handed to the door.
 *
 * A failed run's email carries the honest line and nothing else, so `document` is null there whatever the
 * caller passed: the layout's own failure line is the body. `link` may be null for the one mail that has
 * nothing to point at (a failed run with no version a public reader could open): the layout builds that
 * mail with no footer at all.
 *
 * @returns {Promise<"sent"|"refused"|"failed"|"unknown">} the door's own outcome, or `failed` for a mail
 *   this module could not build or a door that threw
 */
async function sendOne(db, deps, {
  report, run, status, recipient, link, sendId, document, allowedLinks, override, privateMail = null,
  dashboardUnset = false, images = [],
}) {
  const pictures = Array.isArray(images) ? images : [];
  let mail;
  try {
    mail = defaultLayout({
      report,
      run,
      document: status === "failed" ? null : document,
      link: link == null ? "" : text(link.url),
      dashboardUnset,
      deliveryMode: text(report.delivery_mode),
      tier: commentTierOf(report, recipient),
      allowedLinks,
      override,
      private: privateMail != null,
      privateItems: privateMail == null ? [] : privateMail.items,
      // Only a dashboard link (tier c) can carry an item anchor; the layout checks the tier as well.
      itemAnchors: link != null && link.kind === "dashboard" && document != null ? document.itemAnchors : [],
      // The map pictures (already verified against the version's manifest): the layout decides which of them
      // this mail carries, and where. Each group one is placed by its `[[map:<value>]]` marker; the rest go
      // after the body. The MIME parts below follow the layout's own answer.
      images: pictures.map((picture) => ({
        cid: picture.cid, alt: picture.alt, group: picture.group ?? null,
      })),
    });
  } catch {
    return "failed";
  }
  // The inline parts are added for exactly the pictures the layout wrote: it places each `cid:` reference
  // itself, so the html that came back is the answer, and the door gets the verified bytes of those.
  const inline = pictures
    .filter((picture) => mail.html.includes(`src="cid:${picture.cid}"`))
    .map((picture) => ({ cid: picture.cid, png: picture.png }));
  try {
    const answer = await deps.sendMail(db, {
      adapterFor: deps.adapterFor,
      approvals: deps.approvals,
      getSecrets: deps.getSecrets,
      now: deps.now,
      localInstanceId: deps.localInstanceId,
    }, {
      sendId, subject: mail.subject, html: mail.html, text: mail.text,
      // The From name is the run's own title (the caller's report object: the in-memory one on a first
      // send, the sealed one on a resend), never a door-side re-read of `reports.title`.
      fromName: report == null || report.title == null ? null : text(report.title),
      ...(inline.length ? { inlineImages: inline } : {}),
    });
    const outcome = text(answer == null ? "" : answer.status);
    return DELIVERY_OUTCOMES.includes(outcome) ? outcome : "failed";
  } catch {
    // The door settles its own row, and an adapter's text (which can quote a server reply or a username)
    // never reaches this module: only the outcome does.
    return "failed";
  }
}

/**
 * One recipient's whole delivery: the link, the row it goes through, the mail and the hold.
 *
 * This is the per-recipient part of `deliver`, and it is shared with `deliverPending` so the two cannot
 * drift apart. `sendId` is that existing `pending` row when the caller has one (`deliverPending`); with
 * none it is `claimSendRow` that decides whether this run still owes this recipient an attempt.
 *
 * THE ORDER IS PROBE, CLAIM, MINT (see the module comment): the probe mints nothing, so a recipient
 * this instance cannot make a link for is skipped with no row at all, and the token a public link
 * carries is minted for the row id that already exists. A mint that fails after the claim settles that
 * row `failed` / `link_mint_failed` here, before anything is mailed, so the row can never be picked up
 * later without a token. The one exception is a FAILED run that wrote no version: a tier `a` or `b`
 * recipient's mail is then built with no link and no token (see the module comment), so the row goes out
 * like any other.
 *
 * @returns {Promise<"sent"|"refused"|"failed"|"unknown"|"nolink"|"skipped"|"private_refused"
 *   |"private_layer_refused">} the door's own outcome,
 *   `failed` for a mail this module could not build, a door that threw, or a token that could not be
 *   minted for a claimed row, `nolink` for a recipient this instance cannot make an absolute link for
 *   (nothing was claimed), `private_refused` for a recipient the private-reports-only rule refuses,
 *   `private_layer_refused` for a destination a drawn private map layer is not released for (nothing was
 *   claimed either), and `skipped` for a recipient the run is already spoken for
 */
async function deliverToRecipient(db, d, {
  report, run, status, recipient, document, allowedLinks, override, artifactId, pinned, now, linkDays,
  sendId = null, privateMail: gatePrivateMail = null, wroteVersion = false, images = [],
  privateDestinations = null,
}) {
  // The private rule is judged again for THIS recipient, right before its mail: the project may have
  // become private since the gate ran, and one recipient's tier is its own.
  let privateMail = gatePrivateMail;
  if (await reportIsPrivate(db, report)) {
    if (privateViolation(report, [recipient])) return "private_refused";
    if (privateMail == null) privateMail = { items: [] };
  }
  const tier = commentTierOf(report, recipient);
  const reportId = text(report == null ? "" : report.id);
  // THE PRIVATE MAP LAYER: a run that draws one reaches a recipient only where the OWNER released that
  // destination (`reports/private-release.js`): the report body when the mail carries it (`email_full`), and
  // the public `/r/<token>` page when the tier mints one (`share_link`, anything but tier `c`). The answer is
  // this delivery pass's (`privateDestinations`, asked once per run), and the check happens before the probe
  // and before any row is claimed. The mint refuses an unreleased token too; this is the send's own check.
  const blocked = privateDestinationsOf(report, recipient)
    .filter((destination) => privateDestinations != null && !privateDestinations.has(destination));
  if (blocked.length) return "private_layer_refused";

  // The probe: `sendId: null` asks only whether a link of this recipient's kind can be made, and writes
  // nothing. A tier `a` or `b` recipient has no link until this instance has a public origin configured
  // (`links.js` `publicOriginOf`), and a tier `c` one has none without a dashboard base; either way
  // nothing is claimed and nothing is mailed, and the owner hears about it in the skip notice. A failed
  // run with no version a public reader could open is the one mail that goes WITHOUT a link, and the
  // probe still decides whether this instance could have made one at all.
  let link = null;
  try {
    link = await d.linkFor(db, {
      report, recipient, run, sendId: null, baseUrl: d.baseUrl, localInstanceId: d.localInstanceId,
      deps: d,
    });
  } catch {
    link = null;
  }
  // A tier `c` recipient on an instance with no dashboard address is mailed with the fixed line and no
  // link (links.js `linkFor` answers `unset`), never skipped and never sent a guessed address.
  const dashboardUnset = tier === DASHBOARD_TIER && link != null && link.kind === "dashboard"
    && link.url == null && link.unset === true;
  if (!dashboardUnset && (link == null || typeof link.url !== "string" || !isAbsoluteHttpUrl(link.url))) {
    return "nolink";
  }

  const rowId = sendId ?? await claimSendRow(db, { report, run, recipient, now });
  if (!rowId) return "skipped";

  // A failed run that wrote no version has no page a public reader could open, so its mail is the honest
  // line alone: no link, no token, and the row goes out like any other. A tier `c` reader keeps the
  // dashboard link (this instance's own run page, which exists without a version), exactly as before.
  // "Did this run write a version?" is the caller's own answer (the run's in-memory version on a first
  // send, the sealed one on a resend), never a read of `report_versions`, which a bot can add to or
  // delete from.
  const failedForPublicReader = status === "failed" && tier !== DASHBOARD_TIER && wroteVersion !== true;
  let mailLink = failedForPublicReader ? null : link;

  // The mint, for the one kind that carries a token and only now that the row it is minted per exists.
  // A tier `c` link is this instance's own dashboard page and needs no token, so it keeps the link the
  // probe already answered and no second read is made.
  if (tier !== DASHBOARD_TIER && !failedForPublicReader) {
    let minted = null;
    try {
      minted = await d.linkFor(db, {
        report, recipient, run, sendId: rowId, baseUrl: d.baseUrl, localInstanceId: d.localInstanceId,
        deps: d,
      });
    } catch {
      // A mint failure (and any other throw) is the same answer: there is no token for this row. The
      // error's own text never reaches the row, a notice or the log, because a mint error is about a
      // link and could name its URL; the row gets the fixed short reason instead.
      minted = null;
    }
    if (minted == null || typeof minted.url !== "string" || !isAbsoluteHttpUrl(minted.url)) {
      // The row is claimed and cannot go: it settles `failed` / `link_mint_failed` (guarded on
      // `pending`, so a row another pass moved is never rewritten), and the count is `failed` so the
      // owner's "some emails were not sent" notice rings. Leaving it `pending` would mail it later with
      // no token, and reaching `sent` without one would break the link in the mail.
      await settlePendingRow(db, rowId, "failed", "link_mint_failed", Number(now));
      return "failed";
    }
    mailLink = minted;
  }

  const outcome = await sendOne(db, d, {
    report, run, status, recipient, link: dashboardUnset ? null : mailLink, sendId: rowId, document,
    allowedLinks, override, privateMail, dashboardUnset, images,
  });
  if (dashboardUnset && (outcome === "sent" || outcome === "unknown")) await ringDashboardUnsetOnce(db, d, link.fault);

  // A mail that did not go leaves no working link: the token this row minted is revoked, and the version
  // hold it carried goes with it, so a failed or refused attempt cannot be opened later by anybody. Best
  // effort: the send row is the record, the outcome is what the caller counts, and a sweep that could not
  // run never changes either. A linkless mail (a failed run with no version) has no token to stamp, so
  // this sweep answers 0 and nothing is written.
  if (outcome !== "sent" && outcome !== "unknown") {
    try {
      await revokeLinkTokens(db, d, { reportId, sendId: rowId });
    } catch {
      // The token still expires on its own (`reports.link_days`), and the row says what happened.
    }
  }

  // The hold is the mail's own promise about one version, so a mail that points at nothing promises
  // nothing: a failed run with no version is not held.
  if ((outcome === "sent" || outcome === "unknown") && pinned != null && artifactId
    && !failedForPublicReader) {
    try {
      await d.holdVersion({
        artifactId,
        n: pinned,
        holder: `report-send:${rowId}`,
        until: now + linkDays * DAY_MS,
      });
    } catch {
      // A version already sent is not unmailed by a hold that could not be written.
    }
  }
  return outcome;
}

/**
 * Deliver one run of one report.
 *
 * @param {object} db a libsql-shaped client
 * @param {object} deps the seam (see the module comment)
 * @param {{report?: object|null, run?: object|null, live?: object|null, status?: string,
 *   artifactVersion?: number|null, result?: object|null, document?: object|string|null,
 *   emailOverride?: {html?: string, text?: string}|null, filesJson?: string|null}} payload `result` is
 *   the run's own result (`{document, allowedLinks, email, ...}`); `document` and `emailOverride`
 *   override what it carries; `filesJson` is the exact version manifest the artifacts store returned for
 *   this run's write (`run.js` passes it), which is what the mail's map picture is verified against
 * @returns {Promise<{sent: number, refused: number, failed: number, unknown: number, skipped: number}>}
 *   never rejects for a per-recipient problem
 */
export async function deliver(db, deps, payload = {}) {
  const d = resolveDeps(db, deps);
  const given = payload != null && typeof payload === "object" ? payload : {};
  // A first send builds its mail from ONE read: the report row the run started with, with its project,
  // delivery mode and default comment tier taken from the VERIFIED live set the run executed (the same
  // values the run's mail seal carries), never from a later read of the bot-writable `reports` columns. The
  // project is the live set's because the private-only gate, the per-recipient check and the link mint all
  // judge it: the row's own `project_id` could say a report is not private.
  const live = given.live ?? null;
  const report = given.report != null && live != null && typeof live.deliveryMode === "string"
    ? {
      ...given.report,
      project_id: live.projectId ?? null,
      delivery_mode: live.deliveryMode,
      comment_tier_default: text(live.commentTierDefault),
    }
    : (given.report ?? null);
  const run = given.run ?? null;
  const result = given.result ?? null;
  const status = text(given.status) || text(run == null ? "" : run.status);
  const counts = zeroCounts();

  // A preview is not an approved run: no notice, no row, no mail.
  if (text(run == null ? "" : run.trigger) === "preview") return counts;
  if (report == null || typeof report !== "object" || !text(report.id)) return counts;

  const secrets = secretsOf(d);
  const title = noticeTitleOf(report);
  const actionUrl = await reportPagePath(db, report);

  // The owner hears about this run before any mail leaves, and whatever the mode and the recipients are.
  const notice = runNoticeOf(report, run, status, title, secrets);
  if (notice) {
    await ring(db, d, {
      ...notice,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId: text(run == null ? "" : run.id) || null },
    });
  }

  // `crow_only`: the report is written and sent to nobody. A DASHBOARD is the same and one step further:
  // it is opened by hand, so it is written, nobody is mailed, and its owner has just been told by the page
  // itself. The notice above was already written for it (a failed or empty run, or notify-every-run), which
  // is exactly what `crow_only` does; nothing after this point runs for either mode.
  if (text(report.delivery_mode) === "crow_only" || isDashboardMode(text(report.delivery_mode))) {
    return counts;
  }

  const artifactId = text(live == null ? "" : live.artifactId) || text(report.artifact_id);
  const pinned = await pinVersion(db, artifactId, given.artifactVersion);

  const document = given.document !== undefined
    ? given.document
    : (result == null ? null : (result.document ?? null));
  const allowedLinks = result != null && Array.isArray(result.allowedLinks) ? result.allowedLinks : [];
  const override = given.emailOverride !== undefined
    ? given.emailOverride
    : (result == null ? null : (result.email ?? null));

  const now = Number(d.now());
  const linkDays = await linkDaysOf(db);
  // The map pictures, decided once for this run: from the document the run assembled, checked against the
  // manifest the artifacts store returned from its own INSERT (never a re-read of the row).
  const images = await mailImagesOf(db, d, {
    document, filesJson: typeof given.filesJson === "string" ? given.filesJson : null,
  });

  let recipients = [];
  try {
    recipients = await listRecipients(db, text(report.id), d.approvals);
  } catch {
    recipients = [];
  }

  const privateMail = await privateGateOf(
    db, d, report, recipients, result == null ? null : result.items,
  );
  if (privateMail && privateMail.refused) {
    await ringPrivateRefusal(db, d, report, run, title, actionUrl, privateMail.refused);
    return counts;
  }

  // THE SEAL FAILED (run.js could not write this run's mail seal): the send door, a resend and a public
  // link all need it, so nothing is mailed. Each approved recipient gets a row settled `refused` /
  // `seal_failed`, so the send log says why, and the owner hears it once with a fixed line.
  if (given.sealFailed === true) {
    for (const recipient of recipients) {
      if (recipient == null || recipient.state !== "approved" || recipient.verified !== true) continue;
      if (await alreadySpokenFor(db, text(run == null ? "" : run.id), text(recipient.id))) continue;
      const rowId = await claimSendRow(db, { report, run, recipient, now });
      if (!rowId) continue;
      await settlePendingRow(db, rowId, "refused", SEAL_FAILED_REASON, now);
      counts.refused += 1;
    }
    await ring(db, d, {
      title: SEAL_FAILED_TITLE,
      body: SEAL_FAILED_BODY,
      priority: "high",
      essential: true,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId: text(run == null ? "" : run.id) || null, reason: SEAL_FAILED_REASON },
    });
    return counts;
  }

  // Skips kept apart: only a missing link is something the owner has to hear about.
  let linkSkips = 0;
  let privateSkips = 0;
  let privateLayerSkips = 0;
  const privateLayerDestinations = new Set();
  // WHICH DESTINATIONS THIS RUN MAY REACH, asked once for the whole pass — and only when this run's own
  // answer says it drew a map at all: a run that drew none reaches both (the judgement answers null for
  // each), so asking would cost a database read for every ordinary report mail in the product.
  const drewSomething = result != null && (result.privateLayers === true
    || (Array.isArray(result.boundarySets) && result.boundarySets.length > 0));
  const allowedDestinations = drewSomething
    ? await allowedDestinationsOf(db, { reportId: text(report.id), runId: text(run == null ? "" : run.id) })
    : null;

  for (const recipient of recipients) {
    if (recipient == null || recipient.state !== "approved" || recipient.verified !== true) continue;

    const outcome = await deliverToRecipient(db, d, {
      report, run, status, recipient, document, allowedLinks, override, artifactId, pinned,
      now, linkDays, privateMail, images, privateDestinations: allowedDestinations,
      wroteVersion: Number.isInteger(Number(given.artifactVersion)) && Number(given.artifactVersion) > 0,
    });
    // A recipient with no absolute link owns no row: the owner hears about it in its own notice below.
    if (outcome === "nolink") {
      counts.skipped += 1;
      linkSkips += 1;
      continue;
    }
    if (outcome === "private_layer_refused") {
      counts.skipped += 1;
      privateLayerSkips += 1;
      for (const destination of privateDestinationsOf(report, recipient)) {
        if (!allowedDestinations.has(destination)) privateLayerDestinations.add(destination);
      }
      continue;
    }    if (outcome === "skipped" || outcome === "private_refused") {
      counts.skipped += 1;
      if (outcome === "private_refused") privateSkips += 1;
      continue;
    }
    if (DELIVERY_OUTCOMES.includes(outcome)) counts[outcome] += 1;
  }

  if (privateSkips > 0) {
    await ringPrivateRefusal(db, d, report, run, title, actionUrl, privateCodeFor(PRIVATE_PUBLIC_TIER));
  }

  // A private map layer goes only where the owner released it: the owner hears it once, with the layers and
  // the destinations that are not allowed, and the notice carries the report id alone.
  if (privateLayerSkips > 0) {
    await ringPrivateLayersNotice(db, d, report, run, actionUrl, title, [...privateLayerDestinations]);
  }

  if (counts.failed + counts.unknown + counts.refused > 0) {
    await ring(db, d, {
      title: emailsNotSentNotice(title),
      body: countsText({
        sent: counts.sent,
        unknown: counts.unknown,
        notSent: counts.failed + counts.refused,
      }),
      priority: "high",
      essential: true,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId: text(run == null ? "" : run.id) || null },
    });
  }

  // A recipient with no link is a mail that never happened and left no send row behind: the one record of
  // it is this notice. One per run, whatever the number of recipients, and essential because nothing else
  // says it. A recipient this run is already spoken for is counted in `skipped` too, and rings nothing.
  if (linkSkips > 0) {
    await ring(db, d, {
      title: emailsSkippedNotice(title),
      body: EMAILS_SKIPPED_BODY,
      priority: "high",
      essential: true,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId: text(run == null ? "" : run.id) || null },
    });
  }

  return counts;
}

/**
 * Does this run already hold a `sent`, `sending` or `unknown` row for this recipient? One of those is the
 * answer "never again", whatever else the log carries beside it.
 */
async function alreadySpokenFor(db, runId, recipientId) {
  const { rows } = await db.execute({
    sql: `SELECT 1 FROM report_sends
           WHERE run_id = ? AND recipient_id = ? AND status IN ('sent', 'sending', 'unknown')
           LIMIT 1`,
    args: [runId, recipientId],
  });
  return rows.length > 0;
}

/**
 * Settle one `pending` row that this pass cannot send, terminally: ONE guarded statement, so only a row
 * that is still `pending` moves. A row another pass claimed (`sending`), sent, or settled some other way
 * is never rewritten by this, and nothing here touches a status other than `pending`.
 *
 * The statuses and reasons are the send door's own vocabulary: `refused` with `recipient_not_approved`
 * (the words the door uses for the same refusal) or `not_pending` (the mail is already spoken for), and
 * `failed` with `no_link` (this instance cannot make a link for that recipient, so nothing was mailed)
 * or with `link_mint_failed` (a row was claimed and the token its public link carries could not be
 * minted, so nothing was mailed either). All of them are internal codes; a person reads the notice,
 * never the row.
 *
 * A write that fails leaves the row exactly as it is: the next pass offers it again.
 *
 * @param {object} db a libsql-shaped client
 * @param {string} id the `report_sends` row id
 * @param {"failed"|"refused"} status the terminal status to settle it as
 * @param {string} reason the short internal reason code
 * @param {number} now one clock for the row's own timestamp
 * @returns {Promise<void>}
 */
async function settlePendingRow(db, id, status, reason, now) {
  if (typeof id !== "string" || !id) return;
  try {
    await db.execute({
      sql: `UPDATE report_sends SET status = ?, reason = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
      args: [status, reason, now, id],
    });
  } catch {
    // A row that could not be settled stays `pending`, and a later pass tries again.
  }
}

/** One run's `pending` rows, oldest first: exactly the rows "Send to the rest" wrote. */
async function pendingSendRows(db, reportId, runId) {
  const { rows } = await db.execute({
    sql: `SELECT id, recipient_id, attempt FROM report_sends
           WHERE run_id = ? AND report_id = ? AND status = 'pending'
           ORDER BY created_at ASC, id ASC`,
    args: [runId, reportId],
  });
  return rows;
}

/**
 * Send the `pending` rows one finished run already holds: the owner's "Send to the rest", delivered.
 *
 * It reads the run (`getRun`), the report (`getReport`) and the version that run wrote (its document, its
 * recorded links), and then hands every `pending` row of the run to the SAME per-recipient path `deliver`
 * uses: the link, the mail, and the hold on the version that was sent. Nothing here makes a row, so a
 * recipient with no `pending` row is never written to (a run's own delivery owns that write), and a
 * recipient whose row is beside a `sent`, `sending` or `unknown` one is never mailed twice: its row
 * settles `refused` / `not_pending`. Every other row this pass cannot send settles too, by
 * `settlePendingRow`: `refused` / `recipient_not_approved` for a recipient that is no longer approved or
 * whose seal no longer verifies, and `failed` / `no_link` for one this instance has no link for, which
 * still counts as a skip and still rings the one skipped-emails notice. A row whose link could not be
 * minted settles `failed` / `link_mint_failed` instead, and that one counts as a FAILED send, so the
 * counts notice rings: a row was claimed and a mail the owner expected did not go. A row settles only
 * from `pending`, so nothing a door or another pass moved is ever rewritten here.
 *
 * A preview run and a run that has not finished send nothing. `crow_only` sends nothing either (and so
 * does a dashboard): that report has no mail, so every `pending` row of its run settles `refused` /
 * `not_live` (nothing will ever claim one) and no notice is written. A failed run's body is the honest line and nothing else,
 * exactly as in `deliver`.
 *
 * The reports scheduler hook's tick calls this (`reports/schedule-hook.js`), for the pairs the rows
 * `send-log.js` wrote; a caller may also drive it directly. The run's own notice was written when the
 * run happened, so none is written here; the "some emails were not sent" notice still is, because a row
 * that failed now is news.
 *
 * @param {object} db a libsql-shaped client
 * @param {object} [deps] the seam (see the module comment)
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<{sent: number, refused: number, failed: number, unknown: number, skipped: number}>}
 *   never rejects for a per-recipient problem
 * @throws {Error} `bad_input` for a missing id, `not_found` when the run or the report is not there,
 *   and `read_failed` when the recipient list could not be read: no row is settled then, because a
 *   question that could not be answered says nothing about who may be mailed
 */
export async function deliverPending(db, deps, { reportId, runId } = {}) {
  const d = resolveDeps(db, deps);
  const counts = zeroCounts();
  if (typeof reportId !== "string" || !reportId) throw fail("bad_input", "reportId");
  if (typeof runId !== "string" || !runId) throw fail("bad_input", "runId");

  const run = await d.getRun(db, runId);
  if (!run || text(run.reportId) !== reportId) throw fail("not_found", "run");
  const report = await getReport(db, reportId);
  if (!report) throw fail("not_found", "report");

  // A preview is never approved mail, and a run that has not finished has nothing to send to the rest of.
  if (text(run.trigger) === "preview") return counts;
  if (!SENDABLE_RUN_STATUSES.includes(text(run.status))) return counts;
  if (text(report.delivery_mode) === "crow_only" || isDashboardMode(text(report.delivery_mode))) {
    // A report with no mail has no row that can ever go: each `pending` row of this run settles
    // `refused` / `not_live` (the door's word for a row nothing will ever claim) instead of sitting in
    // the hook's scan for the life of the log. Nothing is mailed and nothing is rung. A dashboard has no
    // recipients at all, so in practice it has no such row; this is the same guard, not a second rule.
    const at = Number(d.now());
    for (const row of await pendingSendRows(db, reportId, runId)) {
      await settlePendingRow(db, text(row.id), "refused", "not_live", at);
    }
    return counts;
  }

  const actionUrl = await reportPagePath(db, report);
  const title = noticeTitleOf(report);
  const now = Number(d.now());
  const linkDays = await linkDaysOf(db);

  let recipients = [];
  try {
    recipients = await listRecipients(db, reportId, d.approvals);
  } catch {
    // A recipient list that could not be read says nothing about any row: every `pending` row of this
    // run is still owed its send. This throws before a row is touched, so the caller retries.
    throw fail("read_failed", "recipients");
  }
  const byId = new Map();
  for (const recipient of recipients) {
    if (recipient == null) continue;
    byId.set(text(recipient.id), recipient);
  }

  // THE MAIL SEAL (mail-seal.js), verified before anything is built: the document, the links, the title
  // and the run's status, error text and late flag all come from the run's own sealed record (or from
  // the version it names, once its digests match), never from a row a bot could have rewritten since.
  // A run whose copy does not verify, or that has no seal (it ran before the seal existed), sends
  // nothing: every `pending` row settles `refused` / `content_unverified` and the owner hears it once.
  const sealed = await verifyRunMail(db, { reportId, runId, run });
  if (!sealed.ok || !SENDABLE_RUN_STATUSES.includes(sealed.status)) {
    const at = Number(d.now());
    let settled = 0;
    for (const row of await pendingSendRows(db, reportId, runId)) {
      await settlePendingRow(db, text(row.id), "refused", MAIL_SEAL_REFUSED, at);
      settled += 1;
    }
    counts.refused += settled;
    if (settled > 0) {
      await ring(db, d, {
        title: emailsNotSentNotice(title),
        body: RESEND_UNVERIFIED_BODY,
        priority: "high",
        essential: true,
        action_url: actionUrl,
        metadata: { reportId: text(report.id), runId, reason: MAIL_SEAL_REFUSED },
      });
    }
    return counts;
  }
  // A run sealed as crow_only has no mail, whatever the row says now.
  if (sealed.deliveryMode === "crow_only") {
    const at = Number(d.now());
    for (const row of await pendingSendRows(db, reportId, runId)) {
      await settlePendingRow(db, text(row.id), "refused", "not_live", at);
    }
    return counts;
  }
  // The title the run's recipients already saw, even when the owner renamed the report since, and the
  // delivery mode and default tier the run was approved with: ONE source for the whole mail, so a row a
  // bot flips between this read and the door's own live check changes nothing in what is sent.
  // The project is the SEALED one only: the report row's `project_id` is bot-writable, so it is never a
  // fallback. A seal with no project over a report that has one is inconsistent and mails nothing; a seal
  // and a report that both name no project go to the private gate with no project, which counts as
  // private whenever the owner has a private list (`reportIsPrivate`).
  const rowProject = report.project_id == null || report.project_id === "" ? null : report.project_id;
  if ((sealed.projectId == null || sealed.projectId === "") && rowProject != null) {
    const at = Number(d.now());
    let settled = 0;
    for (const row of await pendingSendRows(db, reportId, runId)) {
      await settlePendingRow(db, text(row.id), "refused", SEAL_INCONSISTENT_REASON, at);
      settled += 1;
    }
    counts.refused += settled;
    if (settled > 0) {
      await ring(db, d, {
        title: emailsNotSentNotice(title),
        body: SEAL_INCONSISTENT_BODY,
        priority: "high",
        essential: true,
        action_url: actionUrl,
        metadata: { reportId: text(report.id), runId, reason: SEAL_INCONSISTENT_REASON },
      });
    }
    return counts;
  }
  const mailReport = {
    ...report,
    title: sealed.title,
    project_id: sealed.projectId ?? null,
    delivery_mode: sealed.deliveryMode,
    comment_tier_default: sealed.commentTierDefault,
  };

  // THE PRIVATE-ONLY GATE judges the SEALED mode, tier and project (a bot that rewrites the report's
  // `project_id` or `delivery_mode` cannot walk a private project's mail past it), against the owner's
  // private list as it stands now. Items are not kept with a finished run, so a private report's late
  // mail carries its line and link only.
  const privateMail = await privateGateOf(db, d, mailReport, recipients, []);
  if (privateMail && privateMail.refused) {
    const at = Number(d.now());
    for (const row of await pendingSendRows(db, reportId, runId)) {
      await settlePendingRow(db, text(row.id), "refused", "private_project", at);
    }
    await ringPrivateRefusal(db, d, mailReport, run, title, actionUrl, privateMail.refused);
    return counts;
  }
  const mailRun = { ...run, status: sealed.status, errorText: sealed.errorText, late: sealed.late };
  const status = sealed.status;
  const mailTitle = noticeTitleOf(mailReport);
  const { artifactId, pinned, allowedLinks, itemAnchors } = sealed;
  // The document a resend may show is the SEALED one, and so are the per-item anchors `verifyRunMail`
  // answered (`itemAnchors`, verified against the sealed digest): the tier `c` layout links them, so they
  // ride WITH the document and are never read from `source_json` a second time here.
  const document = sealed.document == null ? null : { ...sealed.document, itemAnchors: itemAnchors ?? [] };
  // The map pictures of the version the seal verified, decided once for this pass: the sealed document has
  // no assets, so `mailImagesOf` reads each picture's bytes from the content-addressed store at the
  // manifest's own key and re-hashes them. Tampered bytes (or a missing blob) leave that picture out; the
  // others still go.
  const images = await mailImagesOf(db, d, { document, filesJson: sealed.filesJson ?? null });

  // THE OWNER'S TAP (mail-seal.js `tappedRowIds`): only a `pending` row a "Send to the rest" tap wrote is
  // sent. A contained bot can INSERT a `pending` row, and the hook's tick would otherwise send it; such a
  // row settles `refused` / `not_requested` and counts as a skip (it rings no notice: a bot's insert is
  // not something the owner has to act on).
  const tapped = await tappedRowIds(db, { reportId, runId });
  let linkSkips = 0;
  let privateLayerSkips = 0;
  const privateLayerDestinations = new Set();
  // A resend goes only where the owner released the private map layers this run drew, judged NOW: a set that
  // turned private after the run, a receipt replaced under it, or a release the owner withdrew since all
  // close the destination here as well as at the mint (`reports/private-release.js`).
  const allowedDestinations = await allowedDestinationsOf(db, { reportId, runId });
  for (const row of await pendingSendRows(db, reportId, runId)) {
    const rowId = text(row.id);
    // The row must be EXACTLY the one a tap entry names (its recipient and attempt) and the entry not yet
    // consumed; then the entry is consumed under the MAC BEFORE anything acts on the row, so a row a bot
    // re-inserts under this id later is refused. A consume that cannot be written sends nothing.
    const entry = tapped.get(rowId);
    if (!tapEntryMatches(entry, row)) {
      await settlePendingRow(db, rowId, "refused", NOT_REQUESTED, now);
      counts.skipped += 1;
      continue;
    }
    // A consume whose record could not be WRITTEN is retried only after a back-off (one minute, doubling
    // to an hour), not on every tick; a refusal (already used, no entry) is final as before.
    const backoffKey = `${text(reportId)}:${text(runId)}:${rowId}`;
    const waiting = consumeBackoff.get(backoffKey);
    if (waiting && Number(now) < waiting.until) {
      counts.skipped += 1;
      continue;
    }
    const consumed = await consumeTapEntryDetailed(db, { reportId, runId, rowId, now });
    if (!consumed.ok) {
      if (consumed.fault) {
        const wait = Math.min(CONSUME_BACKOFF_MAX_MS, waiting ? waiting.wait * 2 : CONSUME_BACKOFF_MS);
        consumeBackoff.set(backoffKey, { until: Number(now) + wait, wait });
        if (consumeBackoff.size > CONSUME_BACKOFF_MAX_KEYS) consumeBackoff.delete(consumeBackoff.keys().next().value);
        console.warn(`[reports] run ${text(runId)}: a send could not be marked used; trying again in ${Math.round(wait / 1000)} s`);
      }
      counts.skipped += 1;
      continue;
    }
    consumeBackoff.delete(backoffKey);
    const recipient = byId.get(text(row.recipient_id)) ?? null;
    // A pending row whose recipient is not approved (or whose seal no longer verifies) is not mail and
    // never will be: it settles `refused` / `recipient_not_approved`, the door's own word for exactly
    // that refusal, so it leaves `pending` instead of being offered again for the life of the log.
    if (!recipient || recipient.state !== "approved" || recipient.verified !== true) {
      await settlePendingRow(db, rowId, "refused", "recipient_not_approved", now);
      counts.skipped += 1;
      continue;
    }
    // A `sent`, `sending` or `unknown` row already answers for this recipient: this row can never go,
    // so it settles `refused` / `not_pending` (the door's word for a row that lost its turn) rather
    // than sitting in the scan for ever.
    if (await alreadySpokenFor(db, runId, recipient.id)) {
      await settlePendingRow(db, rowId, "refused", "not_pending", now);
      counts.skipped += 1;
      continue;
    }

    const outcome = await deliverToRecipient(db, d, {
      report: mailReport, run: mailRun, status, recipient, document, allowedLinks, override: null,
      artifactId, pinned, now, linkDays, sendId: rowId, privateMail, images, wroteVersion: pinned != null,
      // The destinations this run may reach, judged from the VERIFIED record and the owner's releases.
      privateDestinations: allowedDestinations,
    });
    if (outcome === "nolink") {
      // Nothing was claimed and nothing was mailed: the row settles `failed` / `no_link`, so it stops
      // being offered (and stops blocking the owner's next tap) and the notice below stays its record.
      await settlePendingRow(db, rowId, "failed", "no_link", now);
      counts.skipped += 1;
      linkSkips += 1;
      continue;
    }
    if (outcome === "private_refused") {
      await settlePendingRow(db, rowId, "refused", "private_project", now);
      counts.skipped += 1;
      continue;
    }
    // A run that drew a private boundary layer refuses a destination the owner has not released, before
    // anything was claimed: the row settles here, exactly the way the private-project refusal above does.
    if (outcome === "private_layer_refused") {
      await settlePendingRow(db, rowId, "refused", PRIVATE_LAYER, now);
      counts.skipped += 1;
      privateLayerSkips += 1;
      for (const destination of privateDestinationsOf(mailReport, recipient)) {
        if (!allowedDestinations.has(destination)) privateLayerDestinations.add(destination);
      }
      continue;
    }
    if (outcome === "skipped") {
      counts.skipped += 1;
      continue;
    }
    if (DELIVERY_OUTCOMES.includes(outcome)) counts[outcome] += 1;
  }

  if (counts.failed + counts.unknown + counts.refused > 0) {
    await ring(db, d, {
      title: emailsNotSentNotice(mailTitle),
      body: countsText({
        sent: counts.sent,
        unknown: counts.unknown,
        notSent: counts.failed + counts.refused,
      }),
      priority: "high",
      essential: true,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId },
    });
  }

  // A private map layer a `pending` row would take out of Crow without a release: one notice, the report id
  // only, so it opens the report page where the owner chooses.
  if (privateLayerSkips > 0) {
    await ringPrivateLayersNotice(db, d, mailReport, mailRun, actionUrl, mailTitle, [...privateLayerDestinations]);
  }

  // The same rule as `deliver`: a recipient this instance has no link for is a mail that did not go.
  // Its row settles `failed` / `no_link` above (or it owns no row at all, in `deliver`), so this notice
  // is the one thing that says so, and it is counted as a skip rather than as a failed send.
  if (linkSkips > 0) {
    await ring(db, d, {
      title: emailsSkippedNotice(mailTitle),
      body: EMAILS_SKIPPED_BODY,
      priority: "high",
      essential: true,
      action_url: actionUrl,
      metadata: { reportId: text(report.id), runId },
    });
  }

  return counts;
}

/**
 * The `(db, payload)` seam `run.js` calls, with boot's own deps already in place.
 *
 * @param {object} [baseDeps] anything `deliver` takes (`adapterFor`, `approvals`, `localInstanceId`, ...)
 * @returns {(db: object, payload: object) => Promise<object>}
 */
export function makeDeliver(baseDeps = {}) {
  const base = baseDeps == null ? {} : baseDeps;
  return function deliverRun(db, payload) {
    return deliver(db, base, payload);
  };
}

/**
 * The `(db, {reportId, runId})` seam a caller with boot's deps calls to send the `pending` rows one run
 * already holds (the owner's "Send to the rest").
 *
 * @param {object} [baseDeps] anything `deliverPending` takes (`sendMail`, `adapterFor`, `approvals`, ...)
 * @returns {(db: object, input: {reportId: string, runId: string}) => Promise<object>}
 */
export function makeDeliverPending(baseDeps = {}) {
  const base = baseDeps == null ? {} : baseDeps;
  return function deliverPendingRun(db, { reportId, runId } = {}) {
    return deliverPending(db, base, { reportId, runId });
  };
}

export default deliver;