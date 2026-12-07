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
 * THE MAP PICTURES. A mail that carries the document may carry inline map pictures (`images: [{cid, alt,
 * group}]`, each approved by `reports/email/map-image.js`): one ungrouped drawing and up to a page of group
 * drawings. A group's picture is placed by the marker a step's own email body carries where that group's
 * map belongs (`[[map:<value>]]`), and every picture no marker placed is written after the body. All of it
 * happens AFTER sanitising (the sanitiser keeps no `cid:` source and no `alt`, and it leaves the marker's
 * plain text alone, which is why the marker can be found here at all) and before the footer (the footer is
 * Crow's own and stays last). Because it happens after the body was judged, a marker NEVER edits the text
 * the judge read, and the rules hold it there:
 *   - IN THE HTML HALF A MARKER IS TOUCHED ONLY WHEN IT IS THE WHOLE CONTENT OF ITS OWN PARAGRAPH. The
 *     sanitiser writes a paragraph with no attribute as `<p>…</p>`, so the one shape a marker may replace
 *     is a `<p>` holding optional whitespace, exactly one marker and optional whitespace
 *     (`MAP_MARKER_PARAGRAPH`). Such a paragraph with a picture of that group becomes
 *     `<p><img src="cid:…" alt="…" width="320"></p>`; with no picture of that group, and on a mail that
 *     carries no picture at all, the whole `<p>…</p>` is removed.
 *   - EVERY OTHER occurrence of `[[map:…]]` IN THE HTML — inside an attribute value, mixed into a
 *     paragraph's words — is left BYTE-IDENTICAL. It is harmless visible text, and leaving it alone is
 *     what keeps the html exactly the half the sanitiser and the link judge saw. The sanitiser keeps an
 *     allowed `href` verbatim, so `<a href="https://example.com/[[map:77001]]">` survives sanitising with
 *     the marker in its URL; a rule anchored on `>`/`<` (or one that blanks every marker) would rewrite
 *     that URL and edit a judged link, so no such rule is used.
 *   - THE TEXT HALF places nothing: every marker there is replaced with ONE SPACE, never with nothing.
 *     Deleting it would join the text on either side into a run the link judge never read (`evil.co` +
 *     marker + `m/p` is `evil.com/p` to a mail client), and a space changes no word a reader reads. So a
 *     reader of the text half never sees marker text, and no marker there can create or break a link.
 * A picture whose group has no marker (and every ungrouped picture) is written after the body as
 * `<p><img src="cid:…" alt="…" width="640"></p>` for an ungrouped one and `width="320"` for a grouped
 * one, in list order. The pictures go only where the document itself goes (a run in `email_full` or `both`
 * mode that did not fail and left a body): a failed run, an `email_link` mail and a private-only mail
 * carry none, and the caller then adds no MIME part for any. The plain-text half carries markers become
 * that one space and ONE fixed line (`MAP_IMAGE_LINE`), on its own, after the body and before the footer,
 * when any picture exists; the line is Crow's own words, so it is never judged as body text. A cid that is
 * not exactly the report shape (`INLINE_IMAGE_CID_RE`) is no image at all. `image` (one picture) is still
 * accepted.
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

/** The width a group drawing is drawn at in a mail: the block's own group rendering width. */
export const MAP_GROUP_IMAGE_WIDTH = 320;

/** A group value as a marker names it (`blocks/present/layered-map.js` `GROUP_VALUE_RE`). */
const MAP_GROUP_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The marker a step's own email body carries where a group's map belongs: `[[map:<value>]]`. The sanitiser
 * keeps it as plain text (it is not a tag, an attribute or a URL), which is what lets the layout find it
 * after the body has been judged. This is the TEXT half's pattern: there every marker becomes one space.
 */
const MAP_MARKER = /\[\[map:([A-Za-z0-9_-]{1,32})\]\]/g;

/**
 * A marker that is the WHOLE CONTENT OF ITS OWN PARAGRAPH: a `<p>` the sanitiser wrote (no attribute at
 * all — see `sanitizeOutgoing`'s allow-list, which keeps none on a paragraph), then optional whitespace,
 * exactly one marker, optional whitespace, then that paragraph's own closing tag. Nothing else in the html
 * half is ever touched: a marker mixed into a paragraph's words, and a marker inside an allowed `href`
 * (the sanitiser keeps that value verbatim), are left byte-identical.
 */
const MAP_MARKER_PARAGRAPH = /<p>\s*\[\[map:([A-Za-z0-9_-]{1,32})\]\]\s*<\/p>/g;

/**
 * The paragraph a mail's map picture is: the `cid:` the send door's inline part answers to, and the map's
 * own title as its alt text. Written after `sanitizeOutgoing` (which keeps no `cid:` source and no `alt`
 * at all), so the cid is checked first and the alt is escaped here.
 */
function mapImageHtml(cid, alt, width = MAP_IMAGE_WIDTH) {
  return `<p><img src="cid:${cid}" alt="${escapeHtml(alt)}" width="${width}"></p>`;
}

/**
 * The map pictures this mail may carry, as `{cid, alt, group}`, in list order: a cid that is not exactly
 * the report shape is no picture, `alt` is one line (the map's own title, or nothing), and a group that is
 * not a group value's shape is no group (so no marker can claim that picture).
 */
function placedImages(image, images) {
  const candidates = Array.isArray(images) ? images.slice() : [];
  if (image != null) candidates.push(image);
  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (candidate == null || typeof candidate !== "object") continue;
    const cid = typeof candidate.cid === "string" && INLINE_IMAGE_CID_RE.test(candidate.cid) ? candidate.cid : "";
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    const group = typeof candidate.group === "string" && MAP_GROUP_RE.test(candidate.group)
      ? candidate.group
      : null;
    out.push({ cid, alt: oneLine(candidate.alt), group });
  }
  return out;
}

/**
 * The body html with each marker-only paragraph become its group's picture (or removed), and the indexes
 * of the pictures that were placed that way.
 *
 * The rule is the block one, and nothing else in the html is ever edited:
 *   - a `<p>` whose whole content is one marker is the ONLY shape touched. With a picture of that group it
 *     becomes `<p><img src="cid:…" alt="…" width="320"></p>`; with no such picture — and on a mail that
 *     carries no picture at all — the paragraph goes whole, so a reader is never shown the syntax;
 *   - EVERY other occurrence of `[[map:…]]` is left BYTE-IDENTICAL, so a marker inside an allowed `href`
 *     keeps that URL exactly as the sanitiser wrote it, and a marker a step mixed into its words stays the
 *     visible text it is. Nothing is blanked here: blanking a marker inside a link value would edit a
 *     judged link, which is the one thing this pass must never do.
 *
 * A `value` that is not a group value's shape is not a marker at all: no picture can be named by it.
 */
function placeMapMarkers(html, pictures) {
  const source = typeof html === "string" ? html : "";
  const used = new Set();
  const out = source.replace(MAP_MARKER_PARAGRAPH, (_paragraph, value) => {
    const index = pictures.findIndex((picture, at) => !used.has(at) && picture.group === value);
    if (index < 0) return "";
    used.add(index);
    return mapImageHtml(pictures[index].cid, pictures[index].alt, MAP_GROUP_IMAGE_WIDTH);
  });
  return { html: out, used };
}

/**
 * The text half with every marker become ONE SPACE, never nothing: the text half places no picture, and
 * deleting a marker there would join the text on either side into a run the link judge already read into
 * one it never did (`evil.com/p` out of `evil.co` + marker + `m/p`). A space changes no word a reader
 * reads, and it is the only replacement that can neither join words nor end a tag.
 */
function blankMapMarkers(text) {
  return (typeof text === "string" ? text : "").replace(MAP_MARKER, " ");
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
 *   (`reports/email/map-image.js`): placed by its marker, else written after the body, and only on a mail
 *   that carries the document. The caller adds the matching MIME part, and adds none when this is null
 * @param {{cid: string, alt?: string, group?: string|null}[]} [input.images] the map pictures a mail may
 *   carry (the version's own page of drawings). Each is placed by its group's `[[map:<value>]]` marker when
 *   that marker is the whole content of its own paragraph, and every one no marker placed is written after
 *   the body, in list order
 * @returns {{subject: string, html: string, text: string}}
 * @throws {Error} `bad_input` when the link is empty (on a run that did not fail) or the delivery mode is
 *   not one this layout builds
 */
export function defaultLayout(input) {
  const given = input != null && typeof input === "object" ? input : {};
  const {
    report = null, run = null, document = null, link = "", deliveryMode, tier = null, allowedLinks = [],
    override = null, private: privateOnly = false, privateItems = [], dashboardUnset = false,
    itemAnchors = [], image = null, images = [],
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
  // The map pictures, on a mail that carries the document and nowhere else: each marker replaced by its
  // group's picture, then every picture no marker placed written after the body (it is Crow's own, so it
  // goes on after the body was judged, like the footer), and ONE fixed line in the text half. A failed run,
  // an email_link mail, a private-only mail and a mail with no document body never carry either.
  const pictures = withDocument && !failed && markdown ? placedImages(image, images) : [];
  // The html half: a marker-only paragraph becomes its group's picture, or (with no such picture, and on a
  // mail that carries no picture at all) is removed whole. Every other marker in the html is left exactly
  // as the sanitised body has it, so the half the judge read is never edited.
  const placed = placeMapMarkers(bodyHtml, pictures);
  bodyHtml = placed.html;
  if (pictures.length) {
    const figures = pictures
      .filter((_picture, at) => !placed.used.has(at))
      .map((picture) => mapImageHtml(picture.cid, picture.alt,
        picture.group ? MAP_GROUP_IMAGE_WIDTH : MAP_IMAGE_WIDTH));
    if (figures.length) bodyHtml = bodyHtml ? `${bodyHtml}\n${figures.join("\n")}` : figures.join("\n");
    bodyText = blankMapMarkers(bodyText);
    bodyText = bodyText ? `${bodyText}\n\n${MAP_IMAGE_LINE}` : MAP_IMAGE_LINE;
  } else {
    // A mail that carries no picture at all places nothing, and its text half still never shows a reader a
    // marker: one space where each marker was, never nothing, so no word is joined into a run the judge
    // above never read.
    bodyText = blankMapMarkers(bodyText);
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