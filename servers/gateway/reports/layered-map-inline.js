/**
 * The layered map's layer switches, for the two pages that show a report version's drawing: the recipient
 * view (`reports/recipient-view.js`) and the owner's run page (`dashboard/panels/report-run/`).
 *
 * WHY CSS ONLY: a recipient page carries no script of any kind (see recipient-view.js's header), and the
 * owner's run page is an inert frame. So a switch is a plain `<input type="checkbox">` the READER ticks, and
 * the drawing responds through the one CSS rule a checkbox can drive on its own:
 * `#lm-<id>-<n>:not(:checked) ~ figure g[data-layer="<n>"]{display:none}`. The `<figure>` is a LATER SIBLING
 * of the checkbox, which is why the switches and the figure are written as siblings and never nested in a
 * wrapper: a general-sibling combinator does not reach inside another element. No CSP changes: both pages
 * already allow inline style (`style-src 'unsafe-inline'`), and nothing here is a script.
 *
 * WHERE THE LABELS COME FROM: never a setting, never a stored row and never a guess. The drawing itself
 * carries one `<g class="lm-layer" data-layer="<n>">` per layer, and `blocks/present/layered-map.js` writes
 * that layer's own label as the group's FIRST CHILD, a `<title>`. This module reads the title back out of
 * the SVG it is about to inline, so a switch can only ever say what the layer group in front of the reader
 * says. The title is XML-escaped owner text; it is decoded for display and re-escaped as HTML, and a title
 * carrying a raw `<` (which the writer never writes) refuses the whole inlining.
 *
 * WHY THE STORED SVG IS REBUILT AND NOT FILTERED: a version's assets are stored bytes, and a report body
 * plus its data helped shape them, so this module trusts nothing it reads. A denylist of forbidden
 * constructs is the wrong shape for that — it is only ever as good as the list is complete. So
 * `rebuildLayeredSvg` TOKENIZES the stored drawing under an ALLOW-LIST (exactly the elements and attributes
 * `blocks/present/layered-map.js` writes, each with a value check) and re-serializes it from those parsed
 * tokens. Anything the allow-list does not name — a comment or any `<!`/`<?` declaration, CDATA, an
 * unquoted or single-quoted attribute, a duplicate attribute, an entity other than the five XML ones or a
 * numeric reference that would decode to markup, a stray `<` or `>` in text, an unbalanced or nested tag —
 * refuses the whole drawing (null), and the page keeps today's `<img>`. `<style>` is refused because it is
 * not on the element allow-list: an inline `<svg>`'s stylesheet applies to the WHOLE page, so a single
 * stored `<style>` could restyle the page it is embedded in. Only the REBUILT bytes are ever inlined, so
 * nothing the stored file says about itself can reach the page as markup.
 *
 * WHAT IS NEVER INLINED: anything but a `^layered-map-[A-Za-z0-9_-]+\.(svg|png)$` asset whose SVG sibling
 * `layered-map-<id>.svg` really is in the version's assets, a version with more than `MAX_INLINE_MAPS` maps,
 * an SVG over the block's own 400 KB budget, and an SVG whose layer groups do not carry a readable title for
 * every one of them. Every refusal is silent on purpose: the reader sees the picture the page shows today.
 */

/** The layered map's own asset paths: `<blockId>` is `[A-Za-z0-9_-]+`, so it is safe in an id and a selector. */
export const LAYERED_MAP_ASSET_RE = /^layered-map-([A-Za-z0-9_-]+)\.(svg|png)$/;

/** The SVG sibling a layer switch set is built from. */
export const LAYERED_MAP_SVG_ASSET_RE = /^layered-map-([A-Za-z0-9_-]+)\.svg$/;

/** The block's own asset budget (`blocks/present/layered-map.js` `MAX_SVG_BYTES`): a bigger drawing is not ours. */
export const MAX_INLINE_SVG_BYTES = 400 * 1024;

/** The most layer-switch sets one page inlines, so a version that somehow carries many is still bounded. */
export const MAX_INLINE_MAPS = 12;

/** The approved heading, exactly: EN and ES. */
export const LAYER_SWITCHES_HEADING = Object.freeze({
  en: "Show layers:",
  es: "Mostrar capas:",
});

/**
 * The drawing's own reading rules, written into the same `<style>` as the switches. They are constants of
 * this repo's code, never a stored sheet: the drawing is 640 px wide and must not overflow a reader's column.
 */
export const LAYER_SWITCH_CSS =
  "figure.lm-figure{margin:1rem 0}figure.lm-figure svg{display:block;max-width:100%;height:auto}";

/** A layer group and its title, as the block writes them: `class` then `data-layer`, then the `<title>`. */
const LAYER_GROUP_RE = /<g\s+class="lm-layer"\s+data-layer="([0-9]{1,2})"\s*>\s*<title>([^<]*)<\/title>/g;

/** Every layer group's opening tag, whether or not a title could be read from it. */
const LAYER_GROUP_OPEN_RE = /class="lm-layer"/g;

/** The characters an HTML text node or attribute value must not carry unescaped. */
function escHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The five XML entities and numeric references the block's `escXml` can produce, decoded for display. */
function decodeXmlText(value) {
  return String(value == null ? "" : value).replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g,
    (whole, dec, hex, named) => {
      if (dec != null) {
        const code = Number(dec);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      if (hex != null) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      switch (named) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos": return "'";
        default: return whole;
      }
    },
  );
}

/** The language the switches are written in: anything starting with `es` is Spanish, as the copy tables read. */
function normalizeLang(lang) {
  return /^es/i.test(String(lang == null ? "" : lang).trim()) ? "es" : "en";
}

/* ------------------------------------------------- the strict rebuild: an allow-list, never a denylist */

/** The elements a drawing may carry: exactly what `blocks/present/layered-map.js` writes, and no more. */
const SVG_ELEMENTS = new Set(["svg", "title", "defs", "pattern", "rect", "line", "g", "path", "text"]);

/** The `svgInlineRefusal` word for an element the allow-list does not name (lower case, as HTML folds it). */
const SVG_ELEMENT_CODES = Object.freeze({
  a: "anchor",
  animate: "element",
  base: "base",
  circle: "element",
  ellipse: "element",
  foreignobject: "foreignObject",
  iframe: "iframe",
  image: "image",
  img: "image",
  link: "link",
  math: "math",
  object: "object",
  script: "script",
  style: "style",
  use: "element",
  video: "element",
});

/**
 * The colour keywords a rebuilt drawing may name. A short, FIXED list: the block writes hex, `none` and
 * `url(#lm-…)` only, so nothing here is needed by this repo's own drawings.
 */
const SVG_COLOR_KEYWORDS = new Set([
  "black", "blue", "brown", "cyan", "gray", "green", "grey", "lightgray", "lightgrey", "lime",
  "magenta", "maroon", "navy", "olive", "orange", "pink", "purple", "red", "silver", "teal",
  "transparent", "white", "yellow",
]);

/** One SVG number, as this module writes them (`n2`, a bare integer, a decimal, a sign). */
const NUM = "-?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)";
const LENGTH_RE = new RegExp(`^${NUM}(?:%|px)?$`);
const NUMBER_LIST_RE = new RegExp(`^${NUM}(?:[\\s,]+${NUM})*$`);

/**
 * Path data, character for character what `<path d>` may carry: the command letters, digits, `.` `,`,
 * whitespace, `e`/`E` (scientific notation) and the `+`/`-` signs.
 *
 * THE HYPHEN IS LAST ON PURPOSE: anywhere else in a character class `+-e` is a RANGE (`+` 0x2B to `e` 0x65),
 * which would admit `<`, `>`, `=`, `;`, `:`, `?`, `@`, `[`, `\`, `]`, `^`, `_` and every A-Z letter —
 * characters no path data carries, and some of them markup-adjacent.
 */
const SVG_PATH_DATA_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,\seE+-]+$/;

/** A pattern's own id, and a local `url(#…)` reference to it. */
const SVG_ID_RE = /^lm-[A-Za-z0-9_-]+$/;
const SVG_LOCAL_URL_RE = /^url\(#lm-[A-Za-z0-9_-]+\)$/;

/** One class token of the drawing's own vocabulary (`lm-layer`, `lm-pin lm-pin-new`, `lm-leader`). */
const SVG_CLASS_TOKEN_RE = /^lm-[a-z0-9-]+$/;

/** `#rgb`, `#rrggbb` and `#rrggbbaa`. */
const SVG_HEX_COLOR_RE = /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?$/;

const SVG_TRANSFORM_NAMES = new Set(["translate", "rotate", "scale"]);
const SVG_ANCHOR_WORDS = new Set(["start", "middle", "end"]);
const SVG_BASELINE_WORDS = new Set([
  "auto", "alphabetic", "central", "hanging", "ideographic", "mathematical", "middle",
  "text-after-edge", "text-before-edge",
]);
const SVG_FONT_FAMILIES = new Set(["sans-serif", "serif", "monospace"]);
const SVG_PAINT_ORDER_WORDS = new Set(["normal", "stroke", "fill", "markers"]);
const SVG_LINEJOIN_WORDS = new Set(["miter", "round", "bevel", "arcs"]);
const SVG_PATTERN_UNITS = new Set(["userSpaceOnUse", "objectBoundingBox"]);

/** The five named entities a drawing may carry, decoded. */
const NAMED_ENTITY_TEXT = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" });

/** One character reference, anchored at `lastIndex` (`y`, so no slice of the rest of the input is made). */
const ENTITY_AT_RE = /&(?:(amp|lt|gt|quot|apos)|#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6}));/y;

/**
 * `value` with its character references decoded STRICTLY, or null when it carries anything else.
 *
 * Only the five XML entities and numeric references are accepted, and a numeric reference that decodes to
 * `<`, `>` or `&` is refused outright: `&#60;script&#62;` is a way of writing markup into a value that a
 * later reader would have to notice, and nothing a drawing this module writes ever needs it.
 *
 * Linear in the length of `value`: one anchored match per `&`, never a slice of the remainder.
 */
function decodeStrict(value) {
  const text = String(value == null ? "" : value);
  let out = "";
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf("&", i);
    if (amp < 0) return out + text.slice(i);
    out += text.slice(i, amp);
    ENTITY_AT_RE.lastIndex = amp;
    const match = ENTITY_AT_RE.exec(text);
    if (!match) return null;
    if (match[1] != null) {
      out += NAMED_ENTITY_TEXT[match[1]];
    } else {
      const code = match[2] != null ? Number(match[2]) : Number.parseInt(match[3], 16);
      if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return null;
      if (code >= 0xd800 && code <= 0xdfff) return null;
      if (code === 0x3c || code === 0x3e || code === 0x26) return null;
      out += String.fromCodePoint(code);
    }
    i = ENTITY_AT_RE.lastIndex;
  }
  return out;
}

/**
 * The rebuild's own escaping (XML text escaping with the five named entities): every text node and every
 * attribute value it writes goes through this, so its own output re-parses to exactly itself.
 */
function escRebuilt(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** A colour: `none`, a hex tone, one of the short keyword list, or a `url(#lm-…)` of this drawing's own. */
function paintValue(value) {
  if (SVG_LOCAL_URL_RE.test(value) || SVG_HEX_COLOR_RE.test(value)) return value;
  const lower = value.toLowerCase();
  if (lower === "none" || SVG_COLOR_KEYWORDS.has(lower)) return lower;
  return null;
}

/** One class attribute: one to eight tokens, every one of them this module's own vocabulary. */
function classValue(value) {
  const tokens = value.trim().split(/\s+/);
  if (!tokens.length || tokens.length > 8) return null;
  if (!tokens.every((token) => SVG_CLASS_TOKEN_RE.test(token))) return null;
  return tokens.join(" ");
}

/** A transform: one or more `translate|rotate|scale(<numbers>)` steps, and nothing else. */
function transformValue(value) {
  const text = value.trim();
  const steps = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let name = null;
    for (const candidate of SVG_TRANSFORM_NAMES) {
      if (text.startsWith(candidate, i)) { name = candidate; break; }
    }
    if (name == null) return null;
    i += name.length;
    if (text[i] !== "(") return null;
    const close = text.indexOf(")", i);
    if (close < 0) return null;
    const args = text.slice(i + 1, close).trim();
    if (!args || !NUMBER_LIST_RE.test(args)) return null;
    steps.push(`${name}(${args})`);
    i = close + 1;
  }
  return steps.length ? steps.join(" ") : null;
}

/** One header value: one to four of a fixed word set, joined with single spaces. */
function wordListValue(value, words) {
  const tokens = value.trim().split(/\s+/);
  if (!tokens.length || tokens.length > 4) return null;
  if (!tokens.every((token) => words.has(token))) return null;
  return tokens.join(" ");
}

/**
 * The attributes a rebuilt drawing may carry, each with the value check that goes with it: the attribute's
 * raw name is the key, and its validator answers the canonical value or null. `xmlns` is checked against the
 * element it sits on; every other name is checked against its value alone.
 */
const SVG_ATTRIBUTES = new Map([
  ["xmlns", (value, element) => (element === "svg" && value === "http://www.w3.org/2000/svg" ? value : null)],
  ["viewBox", (value) => (NUMBER_LIST_RE.test(value) && value.split(/[\s,]+/).length === 4 ? value : null)],
  ["width", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["height", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["x", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["y", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["x1", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["y1", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["x2", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["y2", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["stroke-width", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["font-size", (value) => (LENGTH_RE.test(value) ? value : null)],
  ["role", (value) => (value === "img" ? value : null)],
  // `aria-label` is owner text (the drawing's title). It is re-escaped on the way out, so any text the
  // entity rule accepted is fine here.
  ["aria-label", (value) => value],
  ["id", (value) => (SVG_ID_RE.test(value) ? value : null)],
  ["patternUnits", (value) => (SVG_PATTERN_UNITS.has(value) ? value : null)],
  ["fill", (value) => paintValue(value)],
  ["stroke", (value) => paintValue(value)],
  ["class", (value) => classValue(value)],
  ["data-layer", (value) => (/^[0-9]{1,2}$/.test(value) ? value : null)],
  ["d", (value) => (SVG_PATH_DATA_RE.test(value) ? value : null)],
  ["fill-rule", (value) => (value === "nonzero" || value === "evenodd" ? value : null)],
  ["stroke-linejoin", (value) => (SVG_LINEJOIN_WORDS.has(value) ? value : null)],
  ["stroke-dasharray", (value) => (NUMBER_LIST_RE.test(value) || value === "none" ? value : null)],
  ["text-anchor", (value) => (SVG_ANCHOR_WORDS.has(value) ? value : null)],
  ["dominant-baseline", (value) => (SVG_BASELINE_WORDS.has(value) ? value : null)],
  ["font-family", (value) => (SVG_FONT_FAMILIES.has(value) ? value : null)],
  ["font-weight", (value) => (/^(?:normal|bold|[1-9]00)$/.test(value) ? value : null)],
  ["paint-order", (value) => wordListValue(value, SVG_PAINT_ORDER_WORDS)],
  ["transform", (value) => transformValue(value)],
]);

/** `svgInlineRefusal`'s word for an element the allow-list does not carry. */
function elementRefusal(name) {
  return SVG_ELEMENT_CODES[String(name).toLowerCase()] ?? "element";
}

/** `svgInlineRefusal`'s word for an attribute that is not allowed, or whose value is not. */
function attributeRefusal(name, value) {
  const lower = String(name).toLowerCase();
  if (lower.startsWith("on")) return "event";
  if (lower === "style") return "style";
  if (lower === "href" || lower === "src" || lower.endsWith(":href")) return "href";
  if ((lower === "fill" || lower === "stroke") && /url\s*\(/i.test(String(value))) return "url";
  return "attribute";
}

/** One text node, escaped, or null when it may not be one (a stray `<`/`>`, a stray `&`). */
function textNodeOf(raw) {
  if (!raw) return "";
  if (raw.includes("<") || raw.includes(">")) return null;
  const decoded = decodeStrict(raw);
  return decoded == null ? null : escRebuilt(decoded);
}

const isSpace = (char) => char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";

/**
 * Tokenize a stored drawing under the allow-list and re-serialize it from the parsed tokens.
 *
 * The grammar accepted is exactly: start tags `<name attr="value" …>` and `<name …/>`, end tags
 * `</name>`, and text. Everything else is a refusal — `<!`/`<?` (so a comment, CDATA and a doctype too),
 * an unquoted or single-quoted attribute value, a bare attribute, a duplicate attribute, an element or
 * attribute the allow-list does not name, a value that fails its check, a stray `<`/`>` or a stray `&` in
 * text, and an unbalanced, nested or trailing tag. Attribute values are re-escaped from their decoded
 * form, so the output carries this module's escaping and never the stored file's.
 *
 * @param {*} svg the stored asset, as text
 * @returns {{ok: true, svg: string} | {ok: false, reason: string}}
 */
function parseLayeredSvg(svg) {
  if (typeof svg !== "string" || !svg.trim()) return { ok: false, reason: "empty" };
  const text = svg.trim();
  if (Buffer.byteLength(text, "utf8") > MAX_INLINE_SVG_BYTES) return { ok: false, reason: "too_large" };
  const refuse = (reason) => ({ ok: false, reason });
  const parts = [];
  const stack = [];
  let rootSeen = false;
  let rootClosed = false;
  let i = 0;

  const pushText = (raw) => {
    if (!raw) return true;
    if (!rootSeen || rootClosed || stack.length === 0) return false;
    const node = textNodeOf(raw);
    if (node == null) return false;
    parts.push(node);
    return true;
  };

  // Sticky, so a name is read AT a position instead of slicing the rest of a 400 KB drawing into it.
  const tagNameAt = /[A-Za-z][A-Za-z0-9:_-]*/y;
  const attributeNameAt = /[A-Za-z_:][A-Za-z0-9_:.-]*/y;

  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) {
      if (!rootSeen) return refuse("not_svg");
      if (!pushText(text.slice(i))) return refuse(rootClosed ? "trailing" : "text");
      break;
    }
    if (lt > i) {
      if (rootClosed) return refuse("trailing");
      if (!rootSeen) return refuse("not_svg");
      if (!pushText(text.slice(i, lt))) return refuse("text");
    }
    i = lt;
    if (text.startsWith("<", i + 1) || text.startsWith("<?", i) || text.startsWith("<!", i)) {
      return refuse("declaration");
    }

    if (text[i + 1] === "/") {
      const gt = text.indexOf(">", i);
      if (gt < 0) return refuse("unbalanced");
      const name = /^([A-Za-z][A-Za-z0-9:_-]*)\s*$/.exec(text.slice(i + 2, gt));
      if (!name) return refuse("unbalanced");
      const closing = name[1];
      if (!SVG_ELEMENTS.has(closing)) return refuse(elementRefusal(closing));
      if (stack.pop() !== closing) return refuse(closing === "svg" ? "svg_close" : "unbalanced");
      if (!stack.length) rootClosed = true;
      parts.push(`</${closing}>`);
      i = gt + 1;
      continue;
    }

    tagNameAt.lastIndex = i + 1;
    const opened = tagNameAt.exec(text);
    if (!opened) return refuse("stray");
    const name = opened[0];
    if (!SVG_ELEMENTS.has(name)) return refuse(elementRefusal(name));
    if (!rootSeen) {
      if (name !== "svg") return refuse("not_svg");
      rootSeen = true;
    } else if (!stack.length) {
      return refuse("trailing");
    }

    let j = i + 1 + name.length;
    const attrs = [];
    const seen = new Set();
    let selfClosing = false;
    for (;;) {
      while (j < text.length && isSpace(text[j])) j += 1;
      if (j >= text.length) return refuse("unbalanced");
      if (text[j] === ">") { j += 1; break; }
      if (text[j] === "/") {
        if (text[j + 1] !== ">") return refuse("stray");
        selfClosing = true;
        j += 2;
        break;
      }
      attributeNameAt.lastIndex = j;
      const attribute = attributeNameAt.exec(text);
      if (!attribute) return refuse("attribute");
      const attrName = attribute[0];
      j += attrName.length;
      while (j < text.length && isSpace(text[j])) j += 1;
      if (text[j] !== "=") return refuse(attributeRefusal(attrName, ""));
      j += 1;
      while (j < text.length && isSpace(text[j])) j += 1;
      if (text[j] !== '"') return refuse(attributeRefusal(attrName, ""));
      const close = text.indexOf('"', j + 1);
      if (close < 0) return refuse("unbalanced");
      const raw = text.slice(j + 1, close);
      j = close + 1;
      if (seen.has(attrName)) return refuse("duplicate");
      seen.add(attrName);
      const validator = SVG_ATTRIBUTES.get(attrName);
      if (!validator) return refuse(attributeRefusal(attrName, raw));
      if (raw.includes("<")) return refuse(attributeRefusal(attrName, raw));
      const decoded = decodeStrict(raw);
      if (decoded == null) return refuse(attributeRefusal(attrName, raw));
      const value = validator(decoded, name);
      if (value == null) return refuse(attributeRefusal(attrName, raw));
      attrs.push(` ${attrName}="${escRebuilt(value)}"`);
    }

    parts.push(`<${name}${attrs.join("")}${selfClosing ? "/" : ""}>`);
    if (selfClosing) {
      if (!stack.length) rootClosed = true;
    } else {
      stack.push(name);
    }
    i = j;
  }

  if (!rootSeen) return refuse("not_svg");
  if (stack.length) return refuse("unbalanced");
  if (!rootClosed) return refuse("not_svg");
  const out = parts.join("");
  if (Buffer.byteLength(out, "utf8") > MAX_INLINE_SVG_BYTES) return refuse("too_large");
  return { ok: true, svg: out };
}

/**
 * The stored drawing rebuilt from its parsed tokens, or null when it may not be inlined at all.
 *
 * This is the ONLY way a drawing becomes markup on either page: the caller inlines what this answers, never
 * the bytes it read, so a construct the allow-list does not name can only ever mean "keep today's `<img>`".
 *
 * @param {*} svg the stored asset, as text
 * @returns {string|null} the rebuilt drawing, or null
 */
export function rebuildLayeredSvg(svg) {
  const parsed = parseLayeredSvg(svg);
  return parsed.ok ? parsed.svg : null;
}

/**
 * Why this SVG may NOT be inlined, or null when it may: `rebuildLayeredSvg`'s verdict, as a short word.
 *
 * Kept beside the rebuild because a caller sometimes wants to say WHY (`empty`, `too_large`, `not_svg`,
 * `declaration`, an element or attribute it does not allow, `url`, `event`, `href`, `duplicate`, `text`,
 * `unbalanced`). It never decides anything on its own: `rebuildLayeredSvg` does.
 *
 * @param {*} svg the stored asset, as text
 * @returns {string|null} a short code, or null
 */
export function svgInlineRefusal(svg) {
  const parsed = parseLayeredSvg(svg);
  return parsed.ok ? null : parsed.reason;
}

/**
 * Every layer group's index and label, in the order the drawing paints them, or null when the drawing does
 * not carry one readable title per group (a switch set is never invented for a drawing it cannot label).
 *
 * @param {string} svg
 * @returns {{index: string, label: string}[]|null}
 */
export function layerSwitchesOf(svg) {
  if (typeof svg !== "string") return null;
  const groups = (svg.match(LAYER_GROUP_OPEN_RE) || []).length;
  const seen = new Set();
  const layers = [];
  for (const match of svg.matchAll(LAYER_GROUP_RE)) {
    const index = match[1];
    if (seen.has(index)) return null;
    seen.add(index);
    layers.push({ index, label: decodeXmlText(match[2]) });
  }
  if (!layers.length || layers.length !== groups) return null;
  return layers;
}

/**
 * One layer-switch block: the stylesheet (this module's rules plus one hide rule per layer), the approved
 * heading, one checkbox and label per layer, then the `<figure>` that carries the drawing.
 *
 * The checkboxes come FIRST and the figure is their later sibling, which is what lets the rule work without
 * a script. Every value here is this module's own or is escaped: the index is `[0-9]` only, the id is the
 * asset's `[A-Za-z0-9_-]+`, and the label is escaped HTML text.
 *
 * @param {{svg: string, id: string, lang?: string}} input
 * @returns {string|null} the markup, or null when it must not be inlined
 */
export function buildLayeredMapBlock({ svg, id, lang = "en" } = {}) {
  const safeId = String(id == null ? "" : id);
  if (!/^[A-Za-z0-9_-]+$/.test(safeId)) return null;
  // The REBUILT drawing is what is inlined and what the switches are labelled from: never the stored bytes.
  const drawing = rebuildLayeredSvg(svg);
  if (drawing == null) return null;
  const layers = layerSwitchesOf(drawing);
  if (!layers) return null;
  const heading = LAYER_SWITCHES_HEADING[normalizeLang(lang)];
  const rules = layers.map((layer) => `#lm-${safeId}-${layer.index}:not(:checked)`
    + ` ~ figure g[data-layer="${layer.index}"]{display:none}`);
  const toggles = layers.map((layer) => `<input type="checkbox" id="lm-${safeId}-${layer.index}" checked>`
    + `<label for="lm-${safeId}-${layer.index}">${escHtml(layer.label)}</label>`).join("\n");
  return `<style>${LAYER_SWITCH_CSS}\n${rules.join("\n")}</style>\n`
    + `<p class="lm-heading">${escHtml(heading)}</p>\n`
    + `${toggles}\n`
    + `<figure class="lm-figure">${drawing}</figure>`;
}

/* ------------------------------------------------------------------------------- reading an <img> tag */

/** The value of the first `name="..."` attribute in one tag, or null (the renderer's own double quotes). */
function attrOf(tag, name) {
  const text = tag.endsWith(">") ? tag.slice(0, -1) : tag;
  const key = " " + name + '="';
  const at = text.indexOf(key);
  if (at < 0) return null;
  const start = at + key.length;
  const end = text.indexOf('"', start);
  return end < 0 ? null : text.slice(start, end);
}

/** The HTML entities a stored attribute can carry, decoded (the renderer's own escapes and numbers). */
function decodeEntities(value) {
  return String(value == null ? "" : value).replace(
    /&(?:#([0-9]{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos|nbsp));/g,
    (whole, dec, hex, named) => {
      if (dec != null) {
        const code = Number(dec);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      if (hex != null) {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      switch (named) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos": return "'";
        case "nbsp": return "\u00a0";
        default: return whole;
      }
    },
  );
}

/**
 * The path inside the version an image's relative `src` names, or null when it cannot name one.
 *
 * A query or a fragment is not part of a stored path, `..` is never followed, and a percent-encoded
 * segment is decoded (the renderer writes a path as-is, but a version may hold a name an older renderer
 * escaped). The recipient view imports this too, so the two modules read an asset path the same way.
 *
 * @param {string} src
 * @returns {string|null}
 */
export function versionPathOf(src) {
  let path = String(src == null ? "" : src).split("#")[0].split("?")[0];
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.startsWith("/")) return null;
  if (path.split("/").some((segment) => segment === ".." || segment === ".")) return null;
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  return path || null;
}

/** Is the `<img>` tag at `[at, end]` the ONLY thing in its paragraph? A block element needs that room. */
function loneInParagraph(html, at, end) {
  const before = html.slice(Math.max(0, at - 200), at);
  if (!/<p(?:\s[^>]*)?>\s*$/i.test(before)) return false;
  return /^\s*<\/p\s*>/i.test(html.slice(end + 1, end + 40));
}

/**
 * The layered map id an image `src` names, or null.
 *
 * One reader for both pages (`reports/recipient-view.js` and the owner run page): the entity escapes a
 * stored attribute carries are undone, then the path is read the one way a version's asset path is read.
 *
 * @param {*} src an `<img src>` value, as stored
 * @returns {string|null} the `<blockId>`, or null when this is not a layered map asset
 */
export function layeredMapIdOfSrc(src) {
  const path = versionPathOf(decodeEntities(src));
  const match = path == null ? null : LAYERED_MAP_ASSET_RE.exec(path);
  return match ? match[1] : null;
}

/** A slot's own class: this module's prefix and a per-call random token no stored body can guess. */
function slotClass() {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `lm-slot-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Replace every layered-map `<img>` that may be inlined with an EMPTY same-page placeholder, and answer the
 * switch blocks to put back once the page's own sanitizer has run.
 *
 * WHY A PLACEHOLDER: the recipient page runs its body through an allow-list that drops `style`, `svg`,
 * `input` and `label` (correctly: nothing stored may bring them). The blocks this module builds are this
 * repo's own markup, so they are inserted AFTER that pass; the placeholder is the only thing that travels
 * through it, inside a `<p>` it is the sole content of. An image that cannot be inlined is left exactly as
 * it was, so the page's existing image pass keeps today's behaviour for it.
 *
 * @param {string} html the body, before the image pass
 * @param {{readAsset?: Function, lang?: string, maxMaps?: number, maxTotalBytes?: number}} [input]
 *   `maxTotalBytes` is this pass's own share of the view's overall asset budget; `bytes` in the answer is
 *   what it spent, so the caller's image pass can count it against the same cap
 * @returns {Promise<{html: string, slots: {slot: string, html: string}[], bytes: number}>}
 */
export async function inlineLayeredMaps(html, {
  readAsset, lang = "en", maxMaps = MAX_INLINE_MAPS, maxTotalBytes = 6_000_000,
} = {}) {
  const source = typeof html === "string" ? html : "";
  const read = typeof readAsset === "function" ? readAsset : async () => null;
  const slots = [];
  let total = 0;
  let out = "";
  let i = 0;
  /** One switch set per asset: a second `<img>` for the same map would reuse the same ids. */
  const used = new Set();
  const lower = source.toLowerCase();

  for (;;) {
    const at = lower.indexOf("<img", i);
    if (at < 0) { out += source.slice(i); break; }
    const next = lower.charAt(at + 4);
    if (!(next === " " || next === "\t" || next === "\n" || next === "\r" || next === ">")) {
      out += source.slice(i, at + 4);
      i = at + 4;
      continue;
    }
    const end = lower.indexOf(">", at);
    if (end < 0) { out += source.slice(i); break; }
    let tag = source.slice(at, end);
    if (tag.endsWith("/")) tag = tag.slice(0, -1).trimEnd();
    const id = layeredMapIdOfSrc(attrOf(tag, "src"));
    if (id == null || used.has(id) || slots.length >= maxMaps || !loneInParagraph(source, at, end)) {
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    let svg = null;
    try {
      const asset = await read(`layered-map-${id}.svg`);
      const body = asset == null ? null : asset.body;
      const bytes = body instanceof Uint8Array ? Buffer.from(body) : null;
      const type = asset && typeof asset.contentType === "string" ? asset.contentType : "";
      if (bytes != null && bytes.length > 0 && bytes.length <= MAX_INLINE_SVG_BYTES
        && /^image\/svg\+xml/i.test(type)) {
        svg = bytes.toString("utf8");
      }
    } catch {
      svg = null;
    }
    const block = svg == null ? null : buildLayeredMapBlock({ svg, id, lang });
    if (block == null || total + Buffer.byteLength(block, "utf8") > maxTotalBytes) {
      // Not inlinable: the `<img>` stays where it is, and the page's image pass keeps today's behaviour.
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    total += Buffer.byteLength(block, "utf8");
    used.add(id);
    const slot = slotClass();
    slots.push({ slot, html: block });
    out += source.slice(i, at) + `<span class="${slot}"></span>`;
    i = end + 1;
  }
  return { html: out, slots, bytes: total };
}

/** A placeholder's class, escaped for a regular expression. */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Put the switch blocks back where their placeholders are, once the page's body has been sanitized.
 *
 * A placeholder that still sits alone in its own paragraph has that whole `<p>` replaced (a `<figure>` may
 * not live inside a `<p>`). A placeholder anywhere else is replaced in place: the block's own elements are
 * siblings there too, so the rule still reaches the figure.
 *
 * @param {string} html the sanitized body
 * @param {{slot: string, html: string}[]} slots
 * @returns {string}
 */
export function applyLayeredMapSlots(html, slots) {
  const source = typeof html === "string" ? html : "";
  if (!Array.isArray(slots) || !slots.length) return source;
  let out = source;
  for (const entry of slots) {
    if (entry == null || typeof entry.slot !== "string" || typeof entry.html !== "string") continue;
    const span = `<span class="${entry.slot}"></span>`;
    const paragraph = new RegExp(`<p(?:\\s[^>]*)?>\\s*${escapeRegExp(span)}\\s*</p>`, "i");
    // A FUNCTION replacement: `entry.html` is built markup that can carry `$&` or `$'` from a layer label,
    // and a string replacement would read those as substitution patterns instead of literal text.
    out = paragraph.test(out) ? out.replace(paragraph, () => entry.html) : out.split(span).join(entry.html);
  }
  return out;
}

/* ------------------------------------------------------------------ the owner page's markdown path */

/** A markdown image line whose destination is a layered map's own asset (the line the block writes). */
const MARKDOWN_MAP_LINE = /^\s*!\[.*\]\(<?layered-map-([A-Za-z0-9_-]+)\.(?:svg|png)>?\)\s*$/;

/** A token paragraph's own word: this module's prefix and a per-call random token no stored body can guess. */
const MARKDOWN_TOKEN_RE = /^LMSWITCH[0-9a-f]{16}$/;

/**
 * Mark the layered map's image lines BEFORE the owner renderer sees them.
 *
 * The owner renderer judges every image against the owner's own image rule, and a version's relative asset
 * path is not one it keeps: it replaces the image with its alt text. That is right for every other image,
 * but it is exactly the line the switches replace, so the line becomes a plain paragraph token here and the
 * block goes back in after the renderer and the frame's sanitizer have run.
 *
 * @param {string} markdown the stored document text
 * @param {Map<string, string>} layeredMaps `<blockId>` → already-built switch block
 * @returns {{markdown: string, slots: {token: string, html: string}[]}}
 */
export function markLayeredMapMarkdown(markdown, layeredMaps) {
  const source = typeof markdown === "string" ? markdown : "";
  const maps = layeredMaps instanceof Map ? layeredMaps : new Map();
  const slots = [];
  if (!source || maps.size === 0) return { markdown: source, slots };
  const used = new Set();
  const lines = source.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    const match = MARKDOWN_MAP_LINE.exec(line);
    const block = match == null || used.has(match[1]) ? null : maps.get(match[1]);
    if (typeof block !== "string") return line;
    used.add(match[1]);
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const token = `LMSWITCH${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    slots.push({ token, html: block });
    // A bare token line is a plain paragraph to marked, and survives the sanitizer as one.
    return token;
  });
  return { markdown: lines.join("\n"), slots };
}

/**
 * Put the switch blocks back where their tokens are: a token that is a paragraph of its own is replaced, with
 * its `<p>` (a `<figure>` may not live inside a `<p>`). A token anywhere else is left as text.
 *
 * @param {string} html the rendered, sanitized frame document
 * @param {{token: string, html: string}[]} slots
 * @returns {string}
 */
export function applyLayeredMapTokens(html, slots) {
  const source = typeof html === "string" ? html : "";
  if (!Array.isArray(slots) || !slots.length) return source;
  let out = source;
  for (const entry of slots) {
    if (entry == null || typeof entry.token !== "string" || typeof entry.html !== "string") continue;
    if (!MARKDOWN_TOKEN_RE.test(entry.token)) continue;
    const paragraph = new RegExp(`<p(?:\\s[^>]*)?>\\s*${entry.token}\\s*</p>`, "i");
    // A function, for the same reason as `applyLayeredMapSlots`: a label may carry `$&` or `$'`.
    out = out.replace(paragraph, () => entry.html);
  }
  return out;
}