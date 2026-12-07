/**
 * A converted case study, back to the BLOG: one dashboard's saved recipe, run fresh, as ONE draft post body
 * with its charts and maps as PNG figures (plan 64/T8).
 *
 * WHY THIS LIVES HERE, AND WHAT IT DOES NOT DO: this module is the pure half. It maps a chart spec onto the
 * blog's existing chart.js renderer, and it turns the sections a recipe run produced into post markdown. It
 * opens no database, fetches nothing, writes nothing: the renderers (`renderChart`, `svgToPng`) and the
 * figure sink (`putFigure`) are injected by the caller, which is the owner CLI. Only the blog renderer's own
 * size limit is imported, because the body it builds has to be one the blog will render whole.
 *
 * THE CHART SUBSET, AND WHY IT REFUSES RATHER THAN GUESSES: the blog draws figures with
 * `servers/blog/figure-renderer.js`, which knows bar, line and scatter (a colour field splits the series),
 * and has no pie. A recipe may hold any Vega-Lite spec, so every spec is judged here BEFORE anything is
 * rendered or written, and a spec outside the subset is a refusal naming the block — never an approximation.
 * A chart drawn wrong is worse than a post that was not published. The same rule covers a `transform`
 * (a fold, a calculate), a `layer`/`concat`/`facet`, a stacked or offset bar, an aggregate, a binned or
 * time-unit axis, a sorted axis, a field named as a path, a second y field, and a spec that points at a URL
 * instead of carrying its data inline.
 *
 * The mapping itself is small because both sides already agreed on a shape: the blog's renderer reads
 * `{type, xCol, yCol, groupCol, colorMap, color, title}` and the rows it is handed, so a bar is a bar, a line
 * is a line (its `point` is ignored, exactly as it is in the blog's renderer), and the colour field becomes
 * the group column.
 *
 * THE FIGURES: a chart section carries one ```vega-lite fence whose spec has the run's rows inline
 * (`data.values`, written by the `chart` present block); a choropleth/map section carries its drawing as an
 * SVG (or PNG) ASSET with the section's own markdown referring to it. Each becomes
 *   <figure class="crow-chart|crow-map"><img src="/blog/figures/p<postId>-<sha256[:16]>.png" …></figure>
 * stored under `figures/p<postId>-<sha256[:16]>.png` in the blog's figures bucket. The name has to match the
 * blog sanitizer's OWNER_FIGURE_NAME (`^(?:\d+|p\d+)-[0-9a-f]{8,64}\.png$`), or the owner markdown renderer
 * drops the image — so the name is built here, from the PNG's own bytes, and checked against that same shape.
 *
 * A NOTE ON THE `p` PREFIX: the blog's figure route (servers/gateway/routes/blog-embed-api.js) reads TWO
 * name spaces, one rule each. A bare `<digits>-<hash>.png` is a case-study SECTION's name, judged by the
 * section rule only. A `p<digits>-<hash>.png` is a POST's own name, served only when that post is
 * published+public AND its body names the file. These figures are named after the POST, so they carry the
 * `p` prefix: without it a republished figure would sit in the section name space, and a private section
 * whose id happened to match a public post's would be served by that post's body (`11-<hash>.png` named by
 * post 11) — a confused-id grant on a public route.
 */
import { createHash } from "node:crypto";

import { OWNER_MD_MAX_INPUT } from "./renderer.js";

/** The plot box every figure is drawn in. */
export const FIGURE_WIDTH = 1200;
export const FIGURE_HEIGHT = 800;

/** Where the blog serves a figure from, and the one filename shape a POST's own figure may have. */
const FIGURE_PREFIX = "/blog/figures/";
const FIGURE_NAME = /^p\d+-[0-9a-f]{8,64}\.png$/;
const FIGURE_CLASS = Object.freeze({ chart: "crow-chart", map: "crow-map" });

/**
 * The most characters of markdown one post body may carry: the blog renderer's own chunk limit
 * (`OWNER_MD_MAX_INPUT`, servers/blog/renderer.js). Over it the renderer no longer renders a document as
 * one piece, so a body that fits is the promise this publisher makes.
 */
export const BODY_MAX_INPUT = OWNER_MD_MAX_INPUT;

/** A `#rgb`/`#rrggbb` colour: what the blog's renderer may be handed as a fixed fill. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/* ------------------------------------------------------------------------------ the chart subset */

/** The mark types the blog's renderer can draw. */
const MARK_KINDS = Object.freeze({ bar: "bar", line: "line", point: "scatter" });

/** Top-level spec keys that are not a chart at all, with the word the refusal uses. */
const REFUSED_TOP = Object.freeze({
  layer: "a layered chart",
  concat: "a concatenated chart",
  hconcat: "a concatenated chart",
  vconcat: "a concatenated chart",
  facet: "a faceted chart",
  repeat: "a repeated chart",
  spec: "a nested chart",
  datasets: "a named dataset",
  projection: "a projected chart",
});

/**
 * Top-level keys this mapper ignores because they cannot change what the picture shows (a schema hint, a
 * view size the figure overrides, a background, text). Anything else is refused by name: a spec is judged
 * whole, never "what this version happened to read".
 */
const IGNORED_TOP = Object.freeze(new Set([
  "$schema", "name", "description", "title", "width", "height", "background", "padding", "autosize",
  "usermeta", "config", "data", "mark", "encoding",
]));

/** The encoding channels understood, and the settings each may carry. */
const CHANNEL_KEYS = Object.freeze({
  x: new Set(["field", "type", "sort", "title", "axis", "format"]),
  y: new Set(["field", "type", "sort", "title", "axis", "format"]),
  color: new Set(["field", "type", "scale", "legend", "title", "axis", "format"]),
});

/** The encoding channels that are a different chart than the one this module can draw. */
const REFUSED_CHANNELS = Object.freeze({
  xOffset: "a grouped bar (an offset channel)",
  yOffset: "a grouped bar (an offset channel)",
  theta: "a pie chart (an angular channel)",
  radius: "a radial chart",
  row: "a faceted chart",
  column: "a faceted chart",
  facet: "a faceted chart",
  shape: "a shape channel",
  size: "a size channel",
  opacity: "an opacity channel",
  detail: "a detail channel",
  order: "a line ordering",
  text: "a text layer",
  href: "a link channel",
});

/** A field channel's own refusals, checked before its keys. */
function channelFieldRefusal(channel, name) {
  if (Array.isArray(channel)) return `the ${name} channel names more than one field`;
  if (channel == null || typeof channel !== "object") return `the ${name} channel names no field`;
  if (Object.hasOwn(channel, "aggregate")) return `the ${name} channel aggregates its field`;
  if (Object.hasOwn(channel, "bin")) return `the ${name} channel bins its field`;
  if (Object.hasOwn(channel, "timeUnit")) return `the ${name} channel uses a time unit`;
  if (Object.hasOwn(channel, "condition")) return `the ${name} channel carries a condition`;
  if (Object.hasOwn(channel, "value") || Object.hasOwn(channel, "datum")) {
    return `the ${name} channel carries a literal value, not a field`;
  }
  if (typeof channel.field !== "string" || !channel.field.trim()) return `the ${name} channel names no field`;
  if (typeof channel.type !== "string" || !channel.type) return `the ${name} channel names no type`;
  return null;
}

/**
 * The row key a Vega-Lite `field` value reads: exactly the rule the report's `chart` block uses to decide
 * which columns travel with a chart (`servers/gateway/reports/blocks/present/chart.js`, `rowKey`). The
 * backslash escapes come off, and an UNESCAPED `.` or `[` starts a nested path, so only the segment before it
 * names the row's own key — which is the key the figure must be drawn from.
 */
function rowKeyOf(field) {
  const escapers = new Set([".", "[", "]", "\\"]);
  let key = "";
  for (let index = 0; index < field.length; index += 1) {
    const character = field[index];
    if (character === "\\" && index + 1 < field.length && escapers.has(field[index + 1])) {
      key += field[index + 1];
      index += 1;
      continue;
    }
    if (character === "." || character === "[") break;
    key += character;
  }
  return key;
}

/** The colour map a colour scale names, or a refusal: only a domain/range pair of strings is drawable. */
function colorMapOf(scale) {
  if (scale === undefined) return { colorMap: null };
  if (scale == null || typeof scale !== "object" || Array.isArray(scale)) {
    return { refused: "the colour scale is not a domain/range pair" };
  }
  const domain = scale.domain;
  const range = scale.range;
  if (!Array.isArray(domain) || !Array.isArray(range) || domain.length === 0
    || domain.length !== range.length) {
    return { refused: "the colour scale is not a domain/range pair of the same length" };
  }
  const colorMap = {};
  for (let index = 0; index < domain.length; index += 1) {
    const value = domain[index];
    const colour = range[index];
    if (typeof value !== "string" || !value || typeof colour !== "string" || !HEX_COLOR.test(colour)) {
      return { refused: "the colour scale is not a domain/range pair of colour strings" };
    }
    colorMap[value] = colour;
  }
  return { colorMap };
}

/** The inline data a spec carries, or a refusal (a spec may carry none: the block adds it at run time). */
function inlineDataOf(data) {
  if (data === undefined) return { values: null };
  if (data == null || typeof data !== "object" || Array.isArray(data)) {
    return { refused: "the chart's data is not inline values" };
  }
  for (const key of Object.keys(data)) {
    if (key === "values") continue;
    if (key === "url") return { refused: "the chart points at a URL instead of carrying its data inline" };
    return { refused: `the chart's data carries "${key}", which this renderer cannot read` };
  }
  if (!Array.isArray(data.values)) return { refused: "the chart's data carries no inline values" };
  return { values: data.values };
}

/**
 * Map one chart block's Vega-Lite spec onto the blog renderer's `renderChart` config.
 *
 * The spec is the one a recipe's `chart` block stores (the AUTHORED one, before the run writes its rows in),
 * so carrying no `data` is normal; a spec that does carry data must carry it inline.
 *
 * @param {object} spec
 * @returns {{config: object, title: string, rows: object[]|null} | {refused: string}}
 */
export function chartConfigFromSpec(spec) {
  const refuse = (reason) => ({ refused: reason });
  if (spec == null || typeof spec !== "object" || Array.isArray(spec)) {
    return refuse("the chart's spec is not an object");
  }

  for (const key of Object.keys(spec)) {
    // A transform is refused by what it does, so the reason names the step (a fold is the one the conversion
    // writes for a grouped bar).
    if (key === "transform") {
      const steps = Array.isArray(spec.transform) ? spec.transform : [spec.transform];
      const folds = steps.some((step) => step != null && typeof step === "object" && Object.hasOwn(step, "fold"));
      return refuse(folds
        ? "a fold transform is not supported"
        : "a transform step is not supported");
    }
    if (Object.hasOwn(REFUSED_TOP, key)) return refuse(`${REFUSED_TOP[key]} is not supported`);
    if (!IGNORED_TOP.has(key)) return refuse(`the chart's "${key}" setting is not supported`);
  }

  const data = inlineDataOf(spec.data);
  if (data.refused) return refuse(data.refused);

  // The title is the figure's alt text (owner data, escaped when the figure is written), so a title that is
  // not text is a refusal rather than a silently missing description.
  let title = "";
  if (spec.title !== undefined) {
    if (typeof spec.title !== "string") return refuse("the chart's title is not text");
    title = spec.title.trim().slice(0, 200);
  }

  // The mark: a string mark is Vega-Lite's own shorthand for `{type: …}`.
  let mark = spec.mark;
  if (typeof mark === "string") mark = { type: mark };
  if (mark == null || typeof mark !== "object" || Array.isArray(mark)) return refuse("the chart names no mark");
  if (typeof mark.type !== "string" || !mark.type) return refuse("the chart names no mark type");
  const kind = MARK_KINDS[mark.type];
  if (!kind) {
    return refuse(`a "${mark.type}" mark (${mark.type === "arc" ? "a pie chart" : "this kind of chart"})`
      + " has no renderer in the blog's chart renderer");
  }
  let markColor = null;
  for (const key of Object.keys(mark)) {
    if (key === "type") continue;
    if (key === "point" && kind === "line") continue; // a line's points are cosmetic; the line is drawn
    if (key === "color" && typeof mark.color === "string") {
      if (!HEX_COLOR.test(mark.color)) return refuse("the mark's colour is not a hex colour");
      markColor = mark.color;
      continue;
    }
    return refuse(`the mark's "${key}" setting is not supported`);
  }

  const encoding = spec.encoding;
  if (encoding == null || typeof encoding !== "object" || Array.isArray(encoding)) {
    return refuse("the chart names no encoding");
  }
  for (const key of Object.keys(encoding)) {
    if (Object.hasOwn(REFUSED_CHANNELS, key)) return refuse(`${REFUSED_CHANNELS[key]} is not supported`);
    // a tooltip only changes what a mouse shows, and a figure has no mouse: it is ignored, not refused.
    if (key === "tooltip") continue;
    if (!Object.hasOwn(CHANNEL_KEYS, key)) return refuse(`the "${key}" channel is not supported`);
  }

  const x = encoding.x;
  const xRefusal = channelFieldRefusal(x, "x");
  if (xRefusal) return refuse(xRefusal);
  const y = encoding.y;
  const yRefusal = channelFieldRefusal(y, "y");
  if (yRefusal) return refuse(yRefusal);
  for (const [name, channel] of [["x", x], ["y", y]]) {
    for (const key of Object.keys(channel)) {
      if (!CHANNEL_KEYS[name].has(key)) return refuse(`the ${name} channel's "${key}" setting is not supported`);
    }
    // A sorted axis is drawn in another order than the rows carry: that is a different picture.
    if (channel.sort !== undefined && channel.sort !== null) {
      return refuse(`the ${name} axis is sorted ("${String(channel.sort)}"), which this renderer cannot do`);
    }
  }
  if (y.type !== "quantitative") return refuse(`the y channel must be quantitative, not "${y.type}"`);
  if (kind === "bar" && !["nominal", "ordinal"].includes(x.type)) {
    return refuse(`a bar's x channel must be nominal or ordinal, not "${x.type}"`);
  }
  if (kind === "line" && !["nominal", "ordinal", "quantitative"].includes(x.type)) {
    return refuse(`a line's x channel must be nominal, ordinal or quantitative, not "${x.type}"`);
  }
  if (kind === "scatter" && x.type !== "quantitative") {
    return refuse(`a scatter's x channel must be quantitative, not "${x.type}"`);
  }

  const config = { type: kind, xCol: rowKeyOf(x.field), yCol: rowKeyOf(y.field) };

  if (encoding.color !== undefined) {
    const color = encoding.color;
    const colorRefusal = channelFieldRefusal(color, "colour");
    if (colorRefusal) return refuse(colorRefusal);
    if (!["nominal", "ordinal"].includes(color.type)) {
      return refuse(`the colour field must be nominal or ordinal, not "${color.type}"`);
    }
    for (const key of Object.keys(color)) {
      if (!CHANNEL_KEYS.color.has(key)) return refuse(`the colour channel's "${key}" setting is not supported`);
    }
    const scaled = colorMapOf(color.scale);
    if (scaled.refused) return refuse(scaled.refused);
    config.groupCol = rowKeyOf(color.field);
    if (scaled.colorMap) config.colorMap = scaled.colorMap;
  }

  if (markColor) config.color = markColor;
  if (title) config.title = title;
  return { config, title, rows: data.values };
}

/* ------------------------------------------------------------------------------ the figures */

/**
 * The blog's figure name for one POST's PNG: `p<postId>-<sha256(png) first 16 hex>.png`.
 *
 * The `p` is the post name space (see "A NOTE ON THE `p` PREFIX" above): a bare `<digits>-<hash>.png`
 * belongs to a case-study SECTION, and the public route judges those digits as a section id only, so a
 * post's figure must never be written into that space.
 */
export function figureNameOf(postId, png) {
  return `p${postId}-${createHash("sha256").update(png).digest("hex").slice(0, 16)}.png`;
}

/** An attribute value with the five characters that would end it escaped. */
function escapeAttr(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

/** The `<figure>` the blog's owner renderer keeps (its sanitizer allows `figure.crow-chart|crow-map`). */
export function figureHtml(kind, name, title) {
  const cls = kind === "map" ? FIGURE_CLASS.map : FIGURE_CLASS.chart;
  return `<figure class="${cls}"><img src="${FIGURE_PREFIX}${name}" alt="${escapeAttr(title)}"`
    + ` width="${FIGURE_WIDTH}" height="${FIGURE_HEIGHT}"></figure>`;
}

/** A refusal from the body builder: the block it is about, and why it cannot be published. */
function bodyRefusal(blockId, reason) {
  return { ok: false, blockId: typeof blockId === "string" ? blockId : "", reason };
}

/**
 * The spec one chart section's markdown carries: a single ```vega-lite fence, and nothing else.
 *
 * @param {string} markdown
 * @returns {{ok: true, spec: object} | {ok: false, reason: string}}
 */
function vegaFenceOf(markdown) {
  const match = /^```vega-lite[ \t]*\n([\s\S]*?)\n```[ \t]*$/.exec(String(markdown).trim());
  if (!match) return { ok: false, reason: "the chart's section is not one vega-lite fence" };
  let spec;
  try {
    spec = JSON.parse(match[1]);
  } catch {
    return { ok: false, reason: "the chart's spec is not readable JSON" };
  }
  if (spec == null || typeof spec !== "object" || Array.isArray(spec)) {
    return { ok: false, reason: "the chart's spec is not an object" };
  }
  return { ok: true, spec };
}

/**
 * Where one section's own asset is referred to, as image markdown: `![alt](path)`. The asset paths are the
 * section's own (written by the block that drew it), so a literal search is exact.
 *
 * @returns {{start: number, end: number, alt: string} | null}
 */
function imageReferenceOf(markdown, path) {
  const tail = `](${path})`;
  const at = markdown.indexOf(tail);
  if (at === -1) return null;
  const start = markdown.lastIndexOf("![", at);
  if (start === -1 || start > at) return null;
  return { start, end: at + tail.length, alt: markdown.slice(start + 2, at) };
}

/** The figure one stored picture becomes, or a refusal naming why it cannot be drawn. */
async function figureOf({ blockId, png, postId, kind, title, putFigure, figures }) {
  if (!Buffer.isBuffer(png) || png.length === 0) {
    return bodyRefusal(blockId, "the renderer answered no picture");
  }
  const name = figureNameOf(postId, png);
  if (!FIGURE_NAME.test(name)) {
    return bodyRefusal(blockId, `the figure's name ${name} is not the shape the blog serves`);
  }
  const key = `figures/${name}`;
  try {
    await putFigure(key, png);
  } catch (error) {
    return bodyRefusal(blockId, `the figure could not be stored (${error?.message || error})`);
  }
  figures.push({ blockId, name, key, kind, bytes: png.length });
  return { ok: true, html: figureHtml(kind, name, title) };
}

/** Every image the section's own assets back, as figures; the rest of its markdown is kept as it is. */
async function sectionImagesToFigures({ section, assets, postId, svgToPng, putFigure, figures }) {
  const blockId = typeof section?.blockId === "string" ? section.blockId : "";
  let markdown = typeof section?.markdown === "string" ? section.markdown : "";
  for (const asset of assets) {
    const path = asset && typeof asset.path === "string" ? asset.path : "";
    const contentType = asset && typeof asset.contentType === "string" ? asset.contentType : "";
    if (!path || typeof asset.base64 !== "string") continue;
    const reference = imageReferenceOf(markdown, path);
    if (!reference) continue;
    let png;
    if (contentType === "image/png") {
      png = Buffer.from(asset.base64, "base64");
    } else if (contentType === "image/svg+xml") {
      if (typeof svgToPng !== "function") {
        return bodyRefusal(blockId, "the map cannot be drawn: no SVG renderer was given");
      }
      const rendered = await svgToPng(Buffer.from(asset.base64, "base64").toString("utf8"), {
        width: FIGURE_WIDTH,
      });
      if (!rendered || rendered.ok !== true) {
        // `too_large` is svg-png.js's own size cap, `refused` its own resource rule: either way, no figure.
        return bodyRefusal(blockId, `the map could not be turned into a picture (${rendered?.code || "unknown"})`);
      }
      png = rendered.png;
    } else {
      continue;
    }
    const figure = await figureOf({
      blockId, png, postId, kind: "map", title: reference.alt, putFigure, figures,
    });
    if (!figure.ok) return figure;
    markdown = markdown.slice(0, reference.start) + figure.html + markdown.slice(reference.end);
  }
  // A picture the section still refers to is one this publisher could not draw: publishing the post with a
  // broken image reference (which the blog renderer would drop) is not an option.
  for (const asset of assets) {
    const path = asset && typeof asset.path === "string" ? asset.path : "";
    if (path && imageReferenceOf(markdown, path)) {
      return bodyRefusal(blockId, `the section's picture ${path} is not one this publisher can draw`);
    }
  }
  return { ok: true, markdown };
}

/**
 * One recipe run's sections as one post body.
 *
 * A chart section becomes a PNG figure rendered by the blog's own chart renderer; a section that carries
 * pictures (a choropleth, a map, a layered map) has each picture it refers to turned into a figure; every
 * other section's markdown is kept exactly as the run wrote it. A chart outside the supported subset refuses
 * the WHOLE body, naming the block, so a caller writes nothing at all.
 *
 * @param {{sections: object[], postId: number, renderChart: Function, svgToPng?: Function,
 *   putFigure: Function}} input `renderChart` draws a chart (the blog's figure-renderer), `svgToPng` turns a
 *   map's SVG into a PNG (servers/gateway/reports/render/svg-png.js), `putFigure(key, buffer)` stores one
 *   figure at `figures/<name>` in the blog's figures bucket
 * @returns {Promise<{ok: true, markdown: string, figures: object[]} | {ok: false, blockId: string,
 *   reason: string}>}
 */
export async function renderDashboardBody({ sections, postId, renderChart, svgToPng, putFigure } = {}) {
  if (!Number.isSafeInteger(postId) || postId <= 0) {
    return bodyRefusal("", "the post id is not a positive whole number, so the figures could not be named");
  }
  if (typeof renderChart !== "function") throw new TypeError("renderDashboardBody needs a renderChart function");
  if (typeof putFigure !== "function") throw new TypeError("renderDashboardBody needs a putFigure function");

  const parts = [];
  const figures = [];
  for (const section of Array.isArray(sections) ? sections : []) {
    const blockId = typeof section?.blockId === "string" ? section.blockId : "";
    const markdown = typeof section?.markdown === "string" ? section.markdown : "";

    if (section?.type === "chart") {
      const fence = vegaFenceOf(markdown);
      if (!fence.ok) return bodyRefusal(blockId, fence.reason);
      const mapped = chartConfigFromSpec(fence.spec);
      if (mapped.refused) return bodyRefusal(blockId, mapped.refused);
      const rows = Array.isArray(fence.spec.data?.values) ? fence.spec.data.values : [];
      let png;
      try {
        png = await renderChart({
          config: mapped.config, rows, width: FIGURE_WIDTH, height: FIGURE_HEIGHT,
        });
      } catch (error) {
        return bodyRefusal(blockId, `the chart renderer failed (${error?.message || error})`);
      }
      const title = mapped.title || mapped.config.yCol || mapped.config.xCol || blockId;
      const figure = await figureOf({
        blockId, png, postId, kind: "chart", title, putFigure, figures,
      });
      if (!figure.ok) return figure;
      parts.push(figure.html);
      continue;
    }

    const assets = Array.isArray(section?.assets) ? section.assets : [];
    if (assets.length) {
      const converted = await sectionImagesToFigures({
        section, assets, postId, svgToPng, putFigure, figures,
      });
      if (!converted.ok) return converted;
      if (converted.markdown.trim()) parts.push(converted.markdown);
      continue;
    }

    if (markdown.trim()) parts.push(markdown);
  }

  return { ok: true, markdown: parts.join("\n\n"), figures };
}

/**
 * Whether a body is over the blog renderer's own limit, as the sentence a refusal prints (null when it fits).
 *
 * @param {string} markdown
 * @returns {string|null}
 */
export function bodySizeRefusal(markdown) {
  const length = typeof markdown === "string" ? markdown.length : 0;
  if (length <= BODY_MAX_INPUT) return null;
  return `the post body would be ${length} characters, over the blog renderer's ${BODY_MAX_INPUT}-character`
    + " limit (OWNER_MD_MAX_INPUT, servers/blog/renderer.js)";
}