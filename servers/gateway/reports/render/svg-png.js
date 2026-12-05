/**
 * One SVG drawing to one PNG, for the parts of a report that travel as a picture.
 *
 * A layered map is drawn here as SVG (the artifacts render kit has no map layer, and a recipient view is
 * script free), and the email copy of it must be a PNG: mail clients strip or refuse inline SVG, so the
 * bitmap is what the recipient actually sees. That makes this module a render step, not a fetch step.
 *
 * It reads NOTHING but the string it is handed, and a drawing that names a resource is refused before the
 * renderer is even imported. That refusal is the guard, and it is not decoration: resvg resolves an
 * ABSOLUTE PATH `href` itself — `<image href="/abs/red.png"/>` renders that file's pixels (a `file://`
 * URL it ignores), so a drawing that names a file on the box is a read of the box. A `data:` URI comes
 * from the text itself, but no `<image>` is permitted either: the map never draws one, so the rule stays
 * whole rather than resting on a URI scheme we would have to judge. The SVG is built from a run's items, so this module must never pass the renderer a
 * drawing that names a resource at all: no `<image>`, no doctype/entity, no `<foreignObject>`, no
 * `<script>`, no `<style>` with an `@import`, no `xlink:href`, no `href=` whose value is anything but a
 * local `#fragment` (quotes optional), and no `url(...)` whose argument is anything but a local
 * `#fragment` either: a paint may only refer to a `#`-named gradient or pattern of the drawing's own, so
 * `url(#lm-1)` renders and `url(/abs/path.png)`, `url('file:///x')` and `url(http://x)` are refused in an
 * attribute, in a `style` attribute and in `<style>` text alike. resvg calls a non-`#` paint target an
 * invalid paint rather than a read, so that last refusal is defence in depth. We also never set
 * `resourcesDir`, never call `imagesToResolve()`/`resolveImage()`, and never hand the renderer a client of
 * any kind. A layered map needs none of the refused things: its pins are shapes, its legend is text.
 *
 * Fonts are optional. A layered map's pins are shapes and its legend is text under the image, so with no
 * system fonts (`loadSystemFonts: false`) text may be dropped but the plot still renders: the renderer is
 * asked for fonts by default, and `CROW_SVG_PNG_NO_SYSTEM_FONTS=1` turns that off on a host where the
 * font scan is slow or the renderer must not look around the filesystem at all.
 *
 * The result is total: this never throws. A drawing too large to be worth rendering, a PNG too large to
 * mail, a missing native renderer and a render failure are all answers, so a caller can drop the image
 * from the mail and keep the report going.
 */
const MAX_SVG_BYTES = 400 * 1024;
const DEFAULT_WIDTH = 640;
const DEFAULT_MAX_BYTES = 300_000;

/**
 * What a drawing may never contain: each of these names something outside the drawing itself.
 * Matched case-insensitively — the parser that reads the drawing is case-insensitive too.
 */
const RESOURCE_PATTERNS = [
  /<image/i,
  /<!DOCTYPE/i,
  /<!ENTITY/i,
  /<foreignObject/i,
  /<script/i,
  /<style[^>]*>[^<]*@import/i,
  /xlink:href/i,
];

/** An `href` attribute and its value, quoted or not; only a leading `#` keeps it inside the drawing. */
const HREF_ATTR = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi;

/**
 * A `url(...)` reference and its argument, quoted or not, leading whitespace allowed — in an attribute
 * (`fill="url(...)"`), in a `style` attribute and in `<style>` text alike. Only a leading `#` keeps the
 * paint target inside the drawing, which is the only shape a layered map ever writes: `url(#lm-1)`.
 */
const URL_FN = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))/gi;

/** Whether the drawing names a resource the renderer would go and fetch. */
function namesResource(svg) {
  if (RESOURCE_PATTERNS.some((pattern) => pattern.test(svg))) return true;
  // Each /g regex carries its last index between calls, so both are reset before a walk.
  HREF_ATTR.lastIndex = 0;
  let match;
  while ((match = HREF_ATTR.exec(svg)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (!value.startsWith("#")) return true;
  }
  URL_FN.lastIndex = 0;
  while ((match = URL_FN.exec(svg)) !== null) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!value.startsWith("#")) return true;
  }
  return false;
}

/** Whether the renderer may scan the host's font directories this run. */
function loadSystemFonts() {
  return process.env.CROW_SVG_PNG_NO_SYSTEM_FONTS !== "1";
}

/**
 * Render one SVG string to a PNG buffer.
 *
 * @param {string} svg the whole drawing, as text
 * @param {{width?: number, maxBytes?: number}} [options] the PNG width, and the largest PNG we will mail
 * @returns {Promise<{ok: true, png: Buffer} |
 *   {ok: false, code: "refused"|"too_large"|"render_failed"|"unavailable"}>}
 */
export async function svgToPng(svg, { width = DEFAULT_WIDTH, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof svg !== "string") return { ok: false, code: "too_large" };

  // A drawing that names a resource is refused FIRST, before the renderer is imported or shown anything:
  // resvg would resolve an absolute path itself, so this is the only place the decision can be made.
  if (namesResource(svg)) return { ok: false, code: "refused" };

  // Size is checked before the native renderer is loaded, so an oversized drawing costs nothing.
  if (Buffer.byteLength(svg, "utf8") > MAX_SVG_BYTES) {
    return { ok: false, code: "too_large" };
  }

  let Resvg;
  try {
    ({ Resvg } = await import("@resvg/resvg-js"));
  } catch {
    return { ok: false, code: "unavailable" };
  }

  try {
    const renderer = new Resvg(svg, {
      fitTo: { mode: "width", value: width },
      background: "#ffffff",
      font: { loadSystemFonts: loadSystemFonts() },
    });
    const png = renderer.render().asPng();
    if (png.length > maxBytes) return { ok: false, code: "too_large" };
    return { ok: true, png };
  } catch {
    return { ok: false, code: "render_failed" };
  }
}