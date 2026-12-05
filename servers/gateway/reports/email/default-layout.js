/**
 * The email one run sends: its subject, its html and its text.
 *
 * WHAT THE BODY IS depends on the delivery mode the report was approved with:
 *   - `email_full` and `both` carry the run's document. Its markdown is rendered by the blog renderer
 *     (`renderMarkdown`) and the rendered html is then judged by `sanitizeOutgoing` against the run's own
 *     allowed URLs, so a URL a model wrote (or a table cell whose value is a whole URL the run's items do
 *     not carry) is replaced by `[link removed]` in the email, and a report email reads as the report
 *     does. The TEXT half is the document's own plain text (the markdown as the assembly wrote it), which
 *     is judged as it is sent: the characters nobody sees stripped, then every refused `http(s)://` or
 *     `www.` run replaced by `[link removed]`. That half is judged on its FINAL text, because it is what a
 *     mail client autolinks, and nothing there is decoded or joined. No footer line is ever judged,
 *     because the footer is Crow's own and goes on after;
 *   - `email_link` carries no report content at all: the reader gets the honest line and the link.
 * The honest line is the failure's own error text (the run engine stored it redacted; it is collapsed to
 * one line and bounded to 500 characters, and the fallback line is used when it is empty), the document's
 * empty line for a run that found nothing, or the "a new run is ready" line for a finished one. A run the
 * engine marked LATE starts with the late line, unless the document the assembly wrote already starts
 * with it.
 *
 * A CUSTOM STEP'S OWN EMAIL (`override`) replaces the document body, not the footer: it is sanitised and
 * judged the same way any outgoing body is, and an override that is empty on both halves falls back to
 * the default body, so an empty template can never empty the email. A FAILED run's body is the honest
 * line and nothing else, so neither the override nor the document replaces it there.
 *
 * THE MAP PICTURE. A mail that carries the document may carry one inline image (`image: {cid, alt}`,
 * approved by `reports/email/map-image.js`). It is written HERE, after the body has been sanitised and
 * before the footer, as `<p><img src="cid:…" alt="…" width="640"></p>` — after sanitising because the
 * sanitiser keeps no `cid:` source and no `alt`, and before the footer because the footer is Crow's own
 * and stays last. The picture goes only where the document itself goes (a run in `email_full` or `both`
 * mode that did not fail and left a body): a failed run, an `email_link` mail and a private-only mail
 * carry no picture, and the caller then adds no MIME part for one. The plain-text half carries one fixed
 * line in its place (`MAP_IMAGE_LINE`), on its own, after the body and before the footer; both are Crow's
 * own words, so neither is judged as body text. A cid that is not exactly the report shape
 * (`INLINE_IMAGE_CID_RE`) is no image at all.
 *
 * THE FOOTER IS ADDED AFTER SANITISING and is never removable: "Open this report: <link>", on its own
 * line, then the one comment line the recipient's tier earns. The link is Crow's own, made for this one
 * recipient, so it is written into the footer directly and is not run through the link judge. That is
 * also why the body is sanitised before the footer goes on: nothing in the body can rewrite, drop or
 * imitate the footer, and the footer is the last thing in both the html and the text.
 *
 * A FAILED RUN MAY CARRY NO LINK AT ALL. A run that did not finish writes no version, so a reader whose
 * page would be a public one has nothing to open: the failed-run mail is the honest line and nothing else,
 * and it is built with no footer rather than a link that goes nowhere. Nothing else may be linkless: any
 * other run without a link is a caller mistake and stays `bad_input`.
 *
 * The subject is the report's title with its control characters removed, its whitespace collapsed and its
 * length bounded; a title with nothing usable in it becomes the fallback subject. A title is never put
 * into the html body, so markup in it cannot reach the email at all.
 */
import { renderMarkdown } from "../../../blog/renderer.js";
import { redactSecrets } from "../../../shared/redact-secrets.js";
import { getSecretValues } from "../../../shared/secret-values.js";
import { LATE_LINE } from "../document.js";
import {
  COMMENT_THERE_LINE,
  EMAIL_LINK_REMOVED,
  EMPTY_LINE,
  FALLBACK_SUBJECT,
  ITEMS_IN_RUN_HEADING,
  LINK_MODE_OK_LINE,
  MAP_IMAGE_LINE,
  OPEN_IN_DASHBOARD_LINE,
  OPEN_REPORT_PREFIX,
  REPLY_TO_COMMENT_LINE,
  RUN_FAILED_FALLBACK_LINE,
  moreItemsLine,
} from "./copy.js";
import { INLINE_IMAGE_CID_RE } from "../../mail/adapter/interface.js";
import { itemAnchorToken, readItemAnchors } from "../item-anchors.js";
import { neutralizeTextRuns, sanitizeOutgoing } from "./sanitize-outgoing.js";

/**
 * The one text a refused link leaves in a mail (copy.js). The judging itself lives in sanitize-outgoing.js,
 * and this module names the constant so both halves of one mail are read from the one place; it is
 * exported so a test can name the wording without a second literal in the tree.
 */
export { EMAIL_LINK_REMOVED };

/** The delivery modes this layout builds a body for. `crow_only` never reaches it. */
export const LAYOUT_DELIVERY_MODES = Object.freeze(["email_full", "email_link", "both"]);

/** The longest subject this layout writes. */
export const SUBJECT_MAX = 150;

/** The longest failure text this layout puts in a body. */
export const RUN_ERROR_MAX = 500;

/** Control characters, with `\n` and `\t` kept (whitespace is collapsed where a line is wanted). */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function fail(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/** Text for display: the characters that would otherwise start markup or end an attribute. */
function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The same text with its control characters dropped, `\n` and `\t` kept. */
function stripControl(value) {
  return String(value == null ? "" : value).replace(CONTROL, "");
}

/** One line: control characters dropped and every run of whitespace made one space. */
function oneLine(value) {
  return stripControl(value).replace(/\s+/g, " ").trim();
}

/** At most `max` characters, never through a surrogate pair (a lone half is not a character). */
function bound(value, max) {
  const text = String(value);
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** The report's title as a subject line, or the fallback when nothing usable is left. */
function subjectOf(report) {
  const title = oneLine(report != null && report.title != null ? report.title : "");
  return bound(title, SUBJECT_MAX).trim() || FALLBACK_SUBJECT;
}

/** The instance's secret values, for the belt-and-braces redaction of a failure's text. */
function secretsOf() {
  try {
    const values = getSecretValues();
    return Array.isArray(values) ? values : [];
  } catch {
    return [];
  }
}

/**
 * A failed run's honest line: the error text the run engine recorded, redacted here as well (it is
 * stored redacted; this pass costs nothing and keeps a secret from a caller-built run row out of a mail),
 * collapsed to one line and bounded. The row arrives camelCase (`errorText`); a stored row's
 * `error_text` is read too.
 */
function errorLine(run) {
  const raw = oneLine(run == null ? "" : (run.errorText ?? run.error_text));
  const line = bound(redactSecrets(raw, secretsOf()), RUN_ERROR_MAX).trim();
  return line || RUN_FAILED_FALLBACK_LINE;
}

/** The one line a body carries when it carries no document. */
function honestLine(status, run) {
  if (status === "failed") return errorLine(run);
  if (status === "empty") return EMPTY_LINE;
  return LINK_MODE_OK_LINE;
}

/** Is this the run the engine marked late? The row stores 1, a mapped row either. */
function isLate(run) {
  return run != null && (run.late === true || Number(run.late) === 1);
}

/** The document's markdown, or "" when the run left no document. */
function markdownOf(document) {
  return document != null && typeof document === "object" && typeof document.markdown === "string"
    ? document.markdown
    : "";
}

/** The custom step's own body, sanitised, or null when it carries nothing at all. */
function overrideBody(override, allowedLinks) {
  if (override == null || typeof override !== "object") return null;
  const body = sanitizeOutgoing(override, allowedLinks);
  return body.html || body.text ? body : null;
}

/** The severities a private mail's badge may name; anything else is left off. */
const PRIVATE_SEVERITIES = Object.freeze(["critical", "high", "medium", "low", "info"]);
/** The most items one private mail lists, and the longest title it shows. */
export const PRIVATE_MAIL_MAX_ITEMS = 50;
export const PRIVATE_TITLE_MAX = 120;

/** Title and severity of each item, nothing else (never detail, links or actions). */
function privateRows(items) {
  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (item == null || typeof item !== "object") continue;
    const title = bound(oneLine(typeof item.title === "string" ? item.title : ""), PRIVATE_TITLE_MAX).trim();
    if (!title) continue;
    const sev = typeof item.severity === "string" ? item.severity.trim().toLowerCase() : "";
    rows.push({
      title,
      severity: PRIVATE_SEVERITIES.includes(sev) ? sev : "",
      // The same token the run page renders for this item (item-anchors.js); null when it has no `id`.
      anchor: itemAnchorToken(Object.hasOwn(item, "id") ? item.id : undefined),
    });
    if (rows.length >= PRIVATE_MAIL_MAX_ITEMS) break;
  }
  return rows;
}

/**
 * A private mail's item list: `[severity] title` per item, each title linked to `<run page link>#item-<token>`
 * when the item has an anchor and the reader is tier `c`. Built to be added AFTER the body is judged (the
 * links are Crow's own), so each title is judged here, alone, against no allowed address. Null when empty.
 */
function privateListBlock(link, tier, items) {
  const rows = privateRows(items);
  if (!rows.length) return null;
  const html = [];
  const text = [];
  for (const row of rows) {
    const judged = sanitizeOutgoing({ html: escapeHtml(row.title), text: row.title }, []);
    const badge = row.severity ? `[${row.severity}]` : "";
    const href = row.anchor && link && tier === "c" ? `${link}#${row.anchor}` : "";
    const titleHtml = href ? `<a href="${escapeHtml(href)}">${judged.html}</a>` : judged.html;
    html.push(`<li>${badge ? `<strong>${escapeHtml(badge)}</strong> ` : ""}${titleHtml}</li>`);
    text.push(`- ${badge ? `${badge} ` : ""}${neutralizeTextRuns(judged.text, [])}${href ? `: ${href}` : ""}`);
  }
  return { html: `<ul>${html.join("")}</ul>`, text: text.join("\n") };
}

/** The one comment line this recipient's tier earns, or "". */
function commentLine(tier) {
  if (tier === "a") return COMMENT_THERE_LINE;
  if (tier === "b") return REPLY_TO_COMMENT_LINE;
  return "";
}

/** The footer with no address to link (a tier `c` mail while no dashboard address is set). */
function unsetFooterHtml(tier) {
  const lines = [`<p>${escapeHtml(OPEN_IN_DASHBOARD_LINE)}</p>`];
  const comment = commentLine(tier);
  if (comment) lines.push(`<p>${escapeHtml(comment)}</p>`);
  return lines.join("\n");
}

function unsetFooterText(tier) {
  const lines = [OPEN_IN_DASHBOARD_LINE];
  const comment = commentLine(tier);
  if (comment) lines.push(comment);
  return lines.join("\n");
}

/** The most item links one mail lists. */
export const EMAIL_ITEM_LINKS_MAX = 50;

/**
 * The per-item links of a tier `c` mail: one `<run page link>#item-<token>` per item that carries an id
 * (item-anchors.js). Crow's own links, built from the recipient's own run-page link, so they are added
 * AFTER the body is judged, like the footer, and the label (item data) is neutralised as any body text is.
 * Returns null when there is nothing to list.
 */
function itemLinksBlock(link, anchors, allowedLinks) {
  const all = readItemAnchors(anchors);
  if (!all.length) return null;
  const shown = all.slice(0, EMAIL_ITEM_LINKS_MAX);
  const rows = shown.map(({ anchor, label }) => ({
    url: `${link}#${anchor}`,
    label: neutralizeTextRuns(label || anchor, allowedLinks),
  }));
  const more = all.length - shown.length;
  const html = [`<p>${escapeHtml(ITEMS_IN_RUN_HEADING)}</p>`, "<ul>"];
  for (const { url, label } of rows) html.push(`<li><a href="${escapeHtml(url)}">${escapeHtml(label)}</a></li>`);
  html.push("</ul>");
  if (more > 0) html.push(`<p>${escapeHtml(moreItemsLine(more))}</p>`);
  const text = [ITEMS_IN_RUN_HEADING];
  for (const { url, label } of rows) text.push(`- ${label}: ${url}`);
  if (more > 0) text.push(moreItemsLine(more));
  return { html: html.join("\n"), text: text.join("\n") };
}

/** The footer's html: the link, then the tier's line, each on its own paragraph. */
function footerHtml(link, tier) {
  const href = escapeHtml(link);
  const lines = [`<p>${OPEN_REPORT_PREFIX}<a href="${href}">${href}</a></p>`];
  const comment = commentLine(tier);
  if (comment) lines.push(`<p>${escapeHtml(comment)}</p>`);
  return lines.join("\n");
}

/** The footer's text: the same words, the link bare. */
function footerText(link, tier) {
  const lines = [OPEN_REPORT_PREFIX + link];
  const comment = commentLine(tier);
  if (comment) lines.push(comment);
  return lines.join("\n");
}

/** The width the inline map picture is drawn at in a mail: the block's own 640 px rendering width. */
export const MAP_IMAGE_WIDTH = 640;

/**
 * The one paragraph a mail's map picture is: the `cid:` the send door's inline part answers to, and the
 * map's own title as its alt text. Written after `sanitizeOutgoing` (which keeps no `cid:` source and no
 * `alt` at all), so the cid is checked first and the alt is escaped here.
 */
function mapImageHtml(cid, alt) {
  return `<p><img src="cid:${cid}" alt="${escapeHtml(alt)}" width="${MAP_IMAGE_WIDTH}"></p>`;
}

/**
 * The map picture this mail may carry, as `{cid, alt}`, or null when it carries none: a cid that is not
 * exactly the report shape is no picture, and `alt` is one line (the map's own title, or nothing).
 */
function placedImage(image) {
  if (image == null || typeof image !== "object") return null;
  const cid = typeof image.cid === "string" && INLINE_IMAGE_CID_RE.test(image.cid) ? image.cid : "";
  return cid ? { cid, alt: oneLine(image.alt) } : null;
}

/**
 * Build one report email.
 *
 * @param {object} input
 * @param {{title?: string}|null} [input.report] the report row (its title is the subject)
 * @param {{status?: string, late?: boolean|number, errorText?: string}|null} [input.run] the run row
 * @param {{markdown?: string, title?: string}|null} [input.document] the run's document, or null
 * @param {string} input.link the recipient's link (required, except for a failed run, which has no version
 *   to point at and is mailed without a footer)
 * @param {boolean} [input.dashboardUnset] a tier `c` mail while this instance has no dashboard address:
 *   built with no link and the fixed "Open the report in your Crow dashboard." line instead
 * @param {"email_full"|"email_link"|"both"} input.deliveryMode the report's approved delivery mode
 * @param {"a"|"b"|"c"|null} [input.tier] the recipient's tier, which picks the footer's comment line
 * @param {string[]|Set<string>} [input.allowedLinks] the URLs the run's own items carry
 * @param {{html?: string, text?: string}|null} [input.override] a custom step's own email body
 * @param {{anchor: string, label: string}[]} [input.itemAnchors] the run's item anchors; listed as per-item
 *   links ONLY for a tier `c` reader (the owner's own dashboard run page) and a mail that carries the
 *   document. A public tier (`a`, `b`) never gets them: the anchor targets a page only the owner can open
 * @param {{cid: string, alt?: string}|null} [input.image] the one inline map picture the mail may carry
 *   (`reports/email/map-image.js`): written after the body, before the footer, and only on a mail that
 *   carries the document. The caller adds the matching MIME part, and adds none when this is null
 * @returns {{subject: string, html: string, text: string}}
 * @throws {Error} `bad_input` when the link is empty (on a run that did not fail) or the delivery mode is
 *   not one this layout builds
 */
export function defaultLayout(input) {
  const given = input != null && typeof input === "object" ? input : {};
  const {
    report = null, run = null, document = null, link = "", deliveryMode, tier = null, allowedLinks = [],
    override = null, private: privateOnly = false, privateItems = [], dashboardUnset = false,
    itemAnchors = [], image = null,
  } = given;
  const status = run != null && typeof run.status === "string" ? run.status : "";
  const url = typeof link === "string" ? link.trim() : "";
  // A failed run's body is the honest line and nothing else, so it is also the one mail that can be built
  // with no link: the run wrote no version, and a link to nothing is worse than none.
  const unset = !url && dashboardUnset === true;
  if (!url && !unset && status !== "failed") throw fail("bad_input", "defaultLayout: the link is required");
  if (!LAYOUT_DELIVERY_MODES.includes(deliveryMode)) {
    throw fail("bad_input", `defaultLayout: ${String(deliveryMode)} is not a delivery mode this layout builds`);
  }
  const subject = subjectOf(report);
  const markdown = markdownOf(document);
  // A private-reports-only project's mail never carries the document or a custom body, whatever mode the
  // row says: the honest line plus each item's title and severity, and the link (detail stays behind login).
  const withDocument = !privateOnly && (deliveryMode === "email_full" || deliveryMode === "both");
  // A failed run's body is the honest line and nothing else: a half report is worse than no report, and
  // a custom template must not replace the sentence that says the run did not finish.
  const failed = status === "failed";
  const custom = withDocument && !failed ? overrideBody(override, allowedLinks) : null;

  let body;
  if (custom) {
    body = custom;
  } else if (withDocument && markdown && !failed) {
    // The document's html is rendered and then judged: the email's html is the report as a reader sees it,
    // with every address the run's items do not carry replaced by the one refusal text. Its text half is
    // the document's own plain text, judged as it is sent further down.
    body = {
      html: sanitizeOutgoing({ html: renderMarkdown(markdown) }, allowedLinks).html,
      text: markdown,
    };
  } else {
    // email_link, a run with no document, or a failed or empty run: the honest line and nothing else.
    const line = honestLine(status, run);
    body = sanitizeOutgoing({ html: `<p>${escapeHtml(line)}</p>`, text: line }, allowedLinks);
  }

  let bodyHtml = body.html;
  let bodyText = body.text;
  // The late line comes first, unless the document the assembly wrote already starts with it (and it is
  // the document this body carries: a custom template replaces it, so the line is put back).
  const documentIsLate = markdown.trimStart().startsWith(LATE_LINE);
  if (isLate(run) && !(documentIsLate && !custom)) {
    bodyHtml = `<p>${escapeHtml(LATE_LINE)}</p>` + (bodyHtml ? `\n${bodyHtml}` : "");
    bodyText = bodyText ? `${LATE_LINE}\n\n${bodyText}` : LATE_LINE;
  }

  // The FINAL plain-text body is judged exactly as a plain-text client receives it (after the late line,
  // before the footer): the characters nobody sees stripped, then every refused run replaced. Whatever the
  // body half was, its text goes through the one rule; the footer lines below are Crow's own and are never
  // judged.
  bodyText = neutralizeTextRuns(bodyText, allowedLinks);
  // The map picture, on a mail that carries the document and nowhere else: the image paragraph after the
  // body (it is Crow's own, so it goes on after the body was judged, like the footer) and the one fixed
  // line in its place in the text half. A failed run, an email_link mail, a private-only mail and a mail
  // with no document body never carry either.
  const picture = withDocument && !failed && markdown ? placedImage(image) : null;
  if (picture) {
    const figure = mapImageHtml(picture.cid, picture.alt);
    bodyHtml = bodyHtml ? `${bodyHtml}\n${figure}` : figure;
    bodyText = bodyText ? `${bodyText}\n\n${MAP_IMAGE_LINE}` : MAP_IMAGE_LINE;
  }
  // The footer goes on after the body is sanitised, so nothing in the body can drop it or pass for it.
  // A linkless failed-run mail has no footer at all: no link line, and no comment line pointing at a page
  // that does not exist.
  // A tier `c` mail with no dashboard address gets the fixed line instead of a link (never a guess).
  // A private project's mail carries its own item list (linked per item); otherwise a tier c mail that
  // carries the document lists its anchored items. Never both.
  const items = privateOnly
    ? (status !== "failed" && status !== "empty" ? privateListBlock(url, tier, privateItems) : null)
    : url && tier === "c" && withDocument && !failed && markdown
      ? itemLinksBlock(url, itemAnchors, allowedLinks)
      : null;
  if (items) {
    bodyHtml = bodyHtml ? `${bodyHtml}\n${items.html}` : items.html;
    bodyText = bodyText ? `${bodyText}\n\n${items.text}` : items.text;
  }
  const footer = url
    ? { html: footerHtml(url, tier), text: footerText(url, tier) }
    : unset
      ? { html: unsetFooterHtml(tier), text: unsetFooterText(tier) }
      : { html: "", text: "" };
  return {
    subject,
    html: footer.html ? (bodyHtml ? `${bodyHtml}\n${footer.html}` : footer.html) : bodyHtml,
    text: footer.text ? (bodyText ? `${bodyText}\n\n${footer.text}` : footer.text) : bodyText,
  };
}