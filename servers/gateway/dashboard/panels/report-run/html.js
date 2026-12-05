/**
 * The report run page's markup (R2-1): the report's title, the run's status and (when it failed) its
 * error, the version the run wrote in an inert frame, and the list of the allowed links the document carries.
 *
 * THE FRAME IS THE POINT. The generic artifact viewer must stay link-inert for every artifact, and the
 * artifact origin's sandbox may not name `allow-popups` (tests/artifact-origin.test.js asserts it), so
 * this page carries its own frame: `sandbox="allow-popups allow-popups-to-escape-sandbox"`, no scripts,
 * no same-origin, no forms, a CSP of its own inside the srcdoc, and EVERY href stripped from the
 * document before it goes in. A link in the stored version is text here; the allowed links the document
 * carries (a target that is in `report_versions.allowed_links_json`, in document order) are listed
 * under the frame, on the page itself.
 *
 * THE LAYERED MAP GETS ITS SWITCHES: a run's layered map writes a PNG (what a mail shows) and an SVG
 * beside it. The document's `![…](layered-map-<blockId>.png)` image line is marked BEFORE the owner
 * renderer sees it, because that renderer refuses a version-relative image and leaves only its alt text.
 * The marked paragraph is replaced by the switch block `reports/layered-map-inline.js` built from that SVG
 * (one CSS-only checkbox per layer, the layer's own label read out of the drawing), because the PNG cannot
 * toggle a layer and this frame carries no script. The blocks arrive already built (`loadReportRun`'s
 * `layeredMaps`) only when the run's own mail seal named the version's manifest and every byte of the SVG
 * passed `reports/layered-map-inline.js`'s allow-list rebuild at load time, so this module never reads an
 * asset and never trusts one: a version with no such map, or one that did not pass, renders exactly as it
 * did before.
 *
 * Every value that came from a row goes through `escapeHtml`, the document included: the whole srcdoc is
 * written as one escaped attribute value.
 */
import sanitizeHtml from "sanitize-html";
import { renderMarkdown } from "../../../../blog/renderer.js";
import { escapeHtml } from "../../shared/components.js";
import { applyLayeredMapTokens, markLayeredMapMarkdown } from "../../../reports/layered-map-inline.js";
import {
  BACK_TO_PROJECT_LINE, ITEMS_IN_RUN_HEADING, LINKS_IN_RUN_HEADING, RUN_FRAME_TITLE, RUN_VIEW_MISSING_LINE,
  VERSION_NOT_AVAILABLE_LINE, moreLinksLine, runStatusLine, versionLine,
} from "../../../reports/email/copy.js";

/**
 * The frame's sandbox. Exactly these two tokens: the document may open a link in a new tab (the run's
 * links are listed outside it anyway), and nothing else: no scripts, no same-origin, no forms.
 */
export const FRAME_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";

/** The policy inside the srcdoc: no network of any kind, inline styles for the renderer's own CSS. */
export const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

/**
 * The tags the frame keeps: what the owner markdown renderer already sanitized to, plus the GFM shapes
 * its own allow-list carries. Nothing here can run a script; the sanitiser runs again anyway.
 */
const FRAME_TAGS = sanitizeHtml.defaults.allowedTags.concat([
  "img", "h1", "h2", "h3", "h4", "h5", "h6", "details", "summary", "figure", "figcaption",
  "del", "ins", "sup", "sub", "table", "thead", "tbody", "tr", "th", "td", "input",
]);

/**
 * The attributes the frame keeps. `a` keeps no href (and no target): a link in a run's version is inert
 * text inside this frame, because where it may point is decided by the recorded link list, not by the
 * document. `img` keeps src because the frame's own CSP allows `data:` images and nothing else.
 */
const FRAME_ATTRS = Object.freeze({
  a: ["name"],
  img: ["src", "alt", "title", "width", "height", "loading"],
  code: ["class"],
  span: ["class"],
  pre: ["class"],
  input: ["type", "checked", "disabled"],
  th: ["align"],
  td: ["align"],
  figure: ["class"],
});

/** The frame's own reading style. Nothing external: the CSP allows no font, sheet or image fetch. */
const FRAME_STYLE = `body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.5;margin:0;padding:1rem;color:#1b1b1f;background:#fff}
h1,h2,h3,h4{line-height:1.25}h1{font-size:1.4rem}h2{font-size:1.2rem}h3{font-size:1.05rem}
a{color:inherit;text-decoration:none}img{max-width:100%;height:auto}
pre{overflow-x:auto;padding:.75rem;background:#f4f4f6;border-radius:6px}code{font-family:ui-monospace,monospace}
table{border-collapse:collapse}th,td{border:1px solid #d5d5dc;padding:.35rem .5rem;text-align:left}`;

/**
 * One artifact version's markdown as the frame's document: the layered map's image lines marked, the rest
 * rendered by the owner renderer, then every href stripped, then the switch blocks put back, then wrapped
 * in the CSP meta and the frame's own style.
 *
 * `layeredMaps` is a `Map` of `<blockId>` to an already-built switch block (`loadReportRun` builds them
 * from the assets of a manifest the run's own mail seal named, each byte-checked and rebuilt under
 * `reports/layered-map-inline.js`'s allow-list). The block goes in
 * after the sanitizer because it is this repo's own markup (`style`, `svg`, `input`, `label`), and only in
 * place of a token paragraph the same module wrote (see `markLayeredMapMarkdown`).
 *
 * @param {string} markdown
 * @param {{layeredMaps?: Map<string, string>|null}} [options]
 * @returns {string} the srcdoc's HTML (not yet escaped for the attribute)
 */
export function frameDocument(markdown, { layeredMaps = null } = {}) {
  const maps = layeredMaps instanceof Map ? layeredMaps : new Map();
  const marked = markLayeredMapMarkdown(typeof markdown === "string" ? markdown : "", maps);
  const rendered = renderMarkdown(marked.markdown);
  const inert = sanitizeHtml(rendered, { allowedTags: FRAME_TAGS, allowedAttributes: FRAME_ATTRS });
  const withMaps = applyLayeredMapTokens(inert, marked.slots);
  return `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>${FRAME_STYLE}</style>${withMaps}`;
}

/** The page's own style. */
export function reportRunCss() {
  return `<style>
  .rr { max-width: 60rem; }
  .rr-back { margin-bottom: 0.75rem; font-size: 0.85rem; }
  .rr-title { font-weight: 600; margin-bottom: 0.25rem; }
  .rr-line, .rr-status, .rr-version { margin-bottom: 0.5rem; color: var(--crow-text-secondary); }
  .rr-error { margin-bottom: 0.75rem; padding: 0.6rem 0.75rem; border-radius: var(--crow-radius-card);
    border: 1px solid var(--crow-error); background: rgba(239,68,68,0.08); word-break: break-word; }
  .rr-frame { width: 100%; min-height: 32rem; border: 1px solid var(--crow-border);
    border-radius: var(--crow-radius-card); background: #fff; }
  .rr-items { margin-bottom: 1rem; }
  .rr-items h3 { font-size: 1rem; margin-bottom: 0.5rem; }
  .rr-items ul { list-style: none; padding: 0; }
  .rr-item { margin-bottom: 0.25rem; padding: 0.3rem 0.5rem; border-radius: var(--crow-radius-card);
    border: 1px solid transparent; word-break: break-word; scroll-margin-top: 1rem; }
  .rr-item:target { border-color: var(--crow-accent, currentColor); background: color-mix(in srgb, var(--crow-accent) 12%, transparent); }
  .rr-links { margin-top: 1.5rem; }
  .rr-links h3 { font-size: 1rem; margin-bottom: 0.5rem; }
  .rr-links ul { list-style: none; }
  .rr-links li { margin-bottom: 0.35rem; word-break: break-all; font-size: 0.85rem; }
  </style>`;
}

/** The 404 body: the path names no report run of this instance. */
export function reportRunMissingHtml() {
  return `<div class="rr rr-missing">
    <p class="rr-line">${escapeHtml(RUN_VIEW_MISSING_LINE)}</p>
    <p class="rr-back"><a href="/dashboard/projects">${escapeHtml(BACK_TO_PROJECT_LINE)}</a></p>
  </div>`;
}

/** The run's links, on the page (never inside the frame). */
function linksSection(view) {
  if (!view.links.length && !view.moreLinks) return "";
  const items = view.links
    .map((url) => `<li><a href="${escapeHtml(url)}" rel="noopener noreferrer" target="_blank">${escapeHtml(url)}</a></li>`)
    .join("");
  const more = view.moreLinks > 0
    ? `<p class="rr-line">${escapeHtml(moreLinksLine(view.moreLinks))}</p>`
    : "";
  return `<section class="rr-links"><h3>${escapeHtml(LINKS_IN_RUN_HEADING)}</h3><ul>${items}</ul>${more}</section>`;
}

/**
 * The run's items that carry an id, one `id="item-<token>"` target each (reports/item-anchors.js). They
 * are on the PAGE, not in the frame: the frame is sandboxed with no scripts, so a `#item-...` in this
 * page's address can only scroll to an element of this page. The label is text, escaped; the token was
 * re-checked by `readItemAnchors` and is escaped again as an attribute value.
 */
function itemsSection(view) {
  const anchors = view.version && Array.isArray(view.version.itemAnchors) ? view.version.itemAnchors : [];
  if (!anchors.length) return "";
  const rows = anchors
    .map(({ anchor, label }) => `<li class="rr-item" id="${escapeHtml(anchor)}">${escapeHtml(label)}</li>`)
    .join("");
  return `<section class="rr-items"><h3>${escapeHtml(ITEMS_IN_RUN_HEADING)}</h3><ul>${rows}</ul></section>`;
}

/** The version the run wrote: its number, and either the inert frame or the not-available line. */
function versionBlock(view) {
  if (!view.version) return "";
  const line = view.version.n == null ? "" : `<p class="rr-version">${escapeHtml(versionLine(view.version.n))}</p>`;
  const body = view.version.markdown == null
    ? `<p class="rr-line">${escapeHtml(VERSION_NOT_AVAILABLE_LINE)}</p>`
    : `<iframe class="rr-frame" title="${escapeHtml(RUN_FRAME_TITLE)}" sandbox="${FRAME_SANDBOX}" srcdoc="${escapeHtml(frameDocument(view.version.markdown, { layeredMaps: view.version.layeredMaps }))}"></iframe>`;
  return line + itemsSection(view) + body;
}

/**
 * The run page body.
 *
 * @param {{project: object, report: object, run: object, version: object|null, links: string[],
 *   moreLinks: number}} view `loadReportRun`'s answer
 * @returns {string}
 */
export function reportRunHtml(view) {
  const home = `/dashboard/project/${encodeURIComponent(view.project.slug)}`;
  const error = view.run.errorText
    ? `<p class="rr-error">${escapeHtml(view.run.errorText)}</p>`
    : "";
  return `<div class="rr" data-report-run>
    <p class="rr-back"><a href="${escapeHtml(home)}">${escapeHtml(BACK_TO_PROJECT_LINE)}</a></p>
    <p class="rr-title">${escapeHtml(view.report.title)}</p>
    <p class="rr-status">${escapeHtml(runStatusLine(view.run.status))}</p>
    ${error}
    ${versionBlock(view)}
    ${linksSection(view)}
  </div>`;
}

export default reportRunHtml;