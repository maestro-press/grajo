/**
 * The one gate for `blog_custom_css`.
 *
 * `blog_custom_css` lives in `dashboard_settings`, and every contained bot has
 * `crow.db` bound read-write, so the value can be written by code that bypasses
 * the owner-only blog tools. It is then printed INSIDE a `<style>` element on
 * the public blog — which is on Tailscale Funnel and shares an origin with the
 * owner's dashboard (the dashboard's own draft preview prints it too) — and the
 * gateway's CSP allows inline script. A raw `</style><script>` in that value is
 * therefore a script on the owner's origin.
 *
 * So the value is judged before it is rendered: `safeBlogCss` returns the CSS
 * when it is plainly harmless and `""` otherwise (the page renders without
 * custom CSS, never with a partial one). The write paths use
 * `blogCssRefusal` to refuse the same values instead of storing them; the owner
 * may still SAVE anything, only rendering refuses.
 *
 * The rules, in one place:
 *   - a backslash is refused everywhere EXCEPT inside the quoted value of a
 *     `content:` declaration (`content: "\201C"`), which is the one place CSS
 *     needs one. An escape anywhere else is text this scan reads one way and a
 *     browser reads another, so it is refused rather than guessed at (see
 *     `backslashesOnlyInContentStrings`). "Inside a string" is decided on the
 *     RAW value with escapes intact: `\"` and `\'` do not close a string, and
 *     an unescaped `\n`, `\r` or `\f` inside one REFUSES the value (a browser
 *     ends the string token there; recovery is not emulated), as does a string
 *     that never closes before the end of the value.
 *   - a quoted string is TEXT to a browser, so a slash-star or star-slash pair
 *     inside one is not a comment (and `url(…)` after it is a real target). A
 *     string that carries either pair is refused as a backstop, and the raw
 *     walk (`scanCssText`) reads strings the way a browser does, so no value's
 *     readings can differ about where a comment starts.
 *   - no `<` at all, in any spelling — including a CSS escape that decodes to
 *     one (`\3c`, `\00003c`, `\3C `), which is why escapes are decoded before
 *     the scan. Without a `<` the value cannot leave the `<style>` element.
 *   - no `@import`, `expression(`, `javascript:`, `behavior:`, `-moz-binding`,
 *     `vbscript:`, `image-set(` — matched case- and whitespace-insensitively
 *     over the WHOLE value, comments and strings included, so `@ import` is
 *     seen too (and a smuggled `@imp\2f*ort` never gets this far: the backslash
 *     rule above refuses it).
 *   - every `url(...)` target is same-origin-relative (`/…`, never `//…`) or an
 *     inline `data:image/` raster (png, jpeg, gif, webp — never svg). Any other
 *     target is a beacon to a third party (the visitor's IP, the fact they read
 *     the page) and is refused. A bare `http:`, `https:` or `//` anywhere in the
 *     value is refused for the same reason. These checks also read the WHOLE
 *     decoded value with nothing stripped: a remote target named inside a
 *     comment or inside a `content:` string is refused too (accepted
 *     over-refusal, since the two readings of such a value can disagree).
 *   - at most 64 KiB.
 *
 * Doubt is always answered "no". There is exactly ONE view for the
 * remote-resource checks — the whole decoded value, case folded, whitespace
 * removed — and no comment-stripped second view that could disagree with it;
 * everything else is decided on the raw value (`scanCssText`). The value itself
 * is never logged — one line per refused value per process, naming only the
 * reason.
 *
 * @module blog-css
 */

/** 64 KiB, in bytes. */
export const MAX_BLOG_CSS_BYTES = 64 * 1024;

/** Tokens that are never legitimate in a theme override (lowercase, no whitespace). */
const FORBIDDEN_TOKENS = Object.freeze([
  ["@import", "import"],
  ["expression(", "expression"],
  ["javascript:", "javascript-url"],
  ["vbscript:", "vbscript-url"],
  ["behavior:", "behavior"],
  ["-moz-binding", "moz-binding"],
  ["image-set(", "image-set"],
]);

/** Inline `data:` URL image types a theme override may carry. Never svg. */
const ALLOWED_DATA_IMAGE = /^(png|jpeg|gif|webp)([;),]|$)/;

/** Reasons already logged in this process (by value hash), so one line each. */
const loggedRefusals = new Set();

/**
 * The property name a quoted string must follow to be a `content:` value:
 * `content` is the whole segment since the last `;`/`{`/`}` (a comment counts
 * as a space), so `-webkit-content:` and `xcontent:` do not qualify.
 */
const CONTENT_PROPERTY = /^content\s*:\s*$/i;

/**
 * One walk over the RAW value that knows where the quoted strings and the
 * comments are, and answers the questions that must be decided with escapes
 * still intact.
 *
 * A quote opens a string (only the FIRST quoted value after `content:` is a
 * content string); inside a string a backslash escapes the NEXT character, so
 * `\"` and `\'` do not close the string and an escaped newline is a
 * continuation, not an end. Everything inside a string is literal text to a
 * browser, including a slash-star pair, which is why a string that carries one
 * is reported (`commentMarkerInString`) and refused by the caller. An
 * unescaped `\n`, `\r` or `\f` inside a string ends the string token in a
 * browser (a bad-string), and a string that is still open at the end of the
 * value is unreadable: both are reported so the caller can refuse the value
 * rather than emulate the recovery. Outside a string a backslash is an escape
 * (reported unless it sat inside a `content:` string earlier), and a slash-star
 * pair opens a comment, which runs to the next star-slash — a comment never
 * opens a string, and a quote inside one is text.
 *
 * This walk builds NO second view of the value: nothing here is stripped for
 * the remote-resource checks, which read the whole decoded value, so the two
 * readings cannot disagree about where a comment or a string is.
 *
 * @param {string} css
 * @returns {{escapeOutsideString: boolean, commentMarkerInString: boolean,
 *   unterminatedComment: boolean, unterminatedString: boolean,
 *   stringNewline: boolean}}
 *   `escapeOutsideString` is true when a backslash sat anywhere but inside a
 *   content string (a comment included); `commentMarkerInString` is true when a
 *   quoted string carried a slash-star or star-slash pair;
 *   `unterminatedComment`/`unterminatedString` are true when a comment or a
 *   string never closes; `stringNewline` is true when an unescaped newline sat
 *   inside a string.
 */
function scanCssText(css) {
  // The text since the last `;`, `{` or `}` — what precedes an opening quote.
  let segment = "";
  let quote = "";
  let inContentString = false;
  let escapeOutsideString = false;
  let commentMarkerInString = false;
  let unterminatedComment = false;
  let unterminatedString = false;
  let stringNewline = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === "\\") {
        // An escape inside a string: allowed only in a `content:` value. The
        // escaped character is skipped (so an escaped quote does not end the
        // string and an escaped newline is a continuation).
        if (!inContentString) escapeOutsideString = true;
        if (i + 1 < css.length) i += 1;
        continue;
      }
      if (ch === "\n" || ch === "\r" || ch === "\f") {
        // A raw newline ends the string token in a browser. Recovery is not
        // emulated: the value is refused, so the string is treated as closed.
        stringNewline = true;
        quote = "";
        inContentString = false;
        continue;
      }
      // A browser reads a string as text: neither pair is a comment in here.
      if ((ch === "/" && css[i + 1] === "*") || (ch === "*" && css[i + 1] === "/")) {
        commentMarkerInString = true;
      }
      if (ch === quote) {
        quote = "";
        inContentString = false;
      }
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      // A backslash in a comment is outside every string; a comment that never
      // closes makes the value unreadable.
      if ((end === -1 ? css.slice(i) : css.slice(i, end + 2)).includes("\\")) {
        escapeOutsideString = true;
      }
      if (end === -1) {
        unterminatedComment = true;
        break;
      }
      // A comment separates tokens, as whitespace would (once per comment).
      segment += " ";
      i = end + 1;
      continue;
    }
    if (ch === "\\") {
      escapeOutsideString = true;
    } else if (ch === ";" || ch === "{" || ch === "}") {
      segment = "";
    } else if (ch === '"' || ch === "'") {
      inContentString = CONTENT_PROPERTY.test(segment.trim());
      quote = ch;
      segment = "";
    } else {
      segment += ch;
    }
  }
  if (quote) unterminatedString = true;
  return {
    escapeOutsideString,
    commentMarkerInString,
    unterminatedComment,
    unterminatedString,
    stringNewline,
  };
}

/**
 * True when every backslash in `css` sits inside the quoted value of a
 * `content:` declaration, which is the only place a theme override needs one.
 *
 * A backslash is an escape: `\3c` is the letter `<` to a browser and four
 * characters to a reader, and a second spelling can hide behind the first
 * (`\5c 33c` writes a literal backslash then `33c`, and a `url(\2f\2f …)`
 * target is a remote one without ever containing `//`). Anywhere but inside a
 * quoted `content:` string, the value is refused instead of decoded again.
 *
 * The scan is strict and deliberately one-sided: the string must OPEN directly
 * after `content:` (optionally with whitespace; nothing else may come between
 * them), quotes inside a comment and inside a `url(...)` are not content
 * strings, and one backslash outside such a string is `false`.
 *
 * @param {string} css
 * @returns {boolean}
 */
export function backslashesOnlyInContentStrings(css) {
  return !scanCssText(css).escapeOutsideString;
}

/**
 * Resolve CSS backslash escapes to the characters they stand for.
 *
 * Only used to CHOOSE, never to render: the returned string is scanned and
 * thrown away, so a lossy or unusual decode can never leak into a page. A
 * hex escape (`\3c`, `\00003c`) becomes its code point; an escaped character
 * (`\<`, `\ `) becomes itself; a lone trailing backslash stays as it is. Every
 * backslash that reaches here already survived `backslashesOnlyInContentStrings`
 * (so it sits in a quoted `content:` value); this decode is what catches the
 * `content: "\3c"` spelling.
 * @param {string} css
 * @returns {string}
 */
export function decodeCssEscapes(css) {
  let out = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const hex = /^[0-9a-fA-F]{1,6}/.exec(css.slice(i + 1, i + 7));
    if (hex) {
      const code = parseInt(hex[0], 16);
      out += code === 0 || code > 0x10ffff ? "\uFFFD" : String.fromCodePoint(code);
      i += hex[0].length;
      continue;
    }
    if (i + 1 >= css.length) {
      out += "\\";
      continue;
    }
    out += css[i + 1];
    i += 1;
  }
  return out;
}

/**
 * The one view the remote-resource checks read: the WHOLE decoded value, case
 * folded, whitespace removed, and NOTHING stripped.
 *
 * Comments and quoted strings are included on purpose. Stripping either one is
 * what let payloads through: a decoded `\"` (or `\22`) closes a string that a
 * comment strip does not see, and a raw newline ends one, so a stripper and a
 * browser disagreed about which part of the value was a comment — and the
 * `url(…)` inside it was never checked. Reading everything means a remote
 * target named inside a comment or inside a `content:` string is refused too.
 * Over-refusal here is the accepted price; under-refusal is a beacon.
 * @param {string} decoded
 * @returns {string}
 */
function remoteCheckView(decoded) {
  return decoded.toLowerCase().replace(/\s+/g, "");
}

/**
 * Judge one `url(...)` target (already decoded, lowercased, whitespace-free).
 * @param {string} raw the text between `url(` and its `)`
 * @returns {string|null} a reason when it must be refused
 */
function urlTargetReason(raw) {
  const target = raw.replace(/^["']/, "").replace(/["']$/, "");
  if (!target) return "empty-url";
  // A quote or a parenthesis left inside the target means the value does not
  // say what it looks like it says; neither does a surviving backslash, nor a
  // control character or a non-ASCII byte (a real target is ASCII and
  // percent-encoded) — which is also what an escape like `\e` leaves behind.
  if (/["'()\\]/.test(target)) return "url-ambiguous";
  if (/[^\x20-\x7e]/.test(target)) return "url-ambiguous";
  if (target.startsWith("//")) return "protocol-relative-url";
  if (target.startsWith("/")) return null;
  if (target.startsWith("data:image/")) {
    return ALLOWED_DATA_IMAGE.test(target.slice("data:image/".length)) ? null : "url-data-type";
  }
  return "url-not-allowed";
}

/**
 * Why `text` may not be rendered (or stored) as blog custom CSS, or `null` when
 * it may. An absent or empty value is `null`: there is nothing to render.
 *
 * @param {unknown} text
 * @returns {string|null} a stable reason code, never the value itself
 */
export function blogCssRefusal(text) {
  if (text === null || text === undefined) return null;
  if (typeof text !== "string") return "not-text";
  if (text === "") return null;
  if (Buffer.byteLength(text, "utf8") > MAX_BLOG_CSS_BYTES) return "too-large";

  const raw = scanCssText(text);
  // A backslash is an escape this scan would have to decode a second time (and
  // a browser decodes exactly once), so it is allowed only where CSS needs one:
  // inside a quoted `content:` value. The raw walk also reads strings the way a
  // browser does: an escaped quote does not close one, an unescaped newline
  // ends one, and a string still open at the end of the value is unreadable.
  // Each reason names the value's own text, before the decode below.
  if (raw.escapeOutsideString) return "backslash-escape";
  if (raw.stringNewline) return "string-newline";
  if (raw.unterminatedString) return "unterminated-string";
  if (raw.unterminatedComment) return "unterminated-comment";

  const decoded = decodeCssEscapes(text);

  // A `<` cannot be part of a style element's text without ending it, whatever
  // spelling it arrived in (escapes are decoded above). This is decided on the
  // DECODED text: the HTML parser does not know CSS comments or strings, so a
  // `<` inside either breaks out just the same.
  if (decoded.includes("<")) return "angle-bracket";

  // Backstop: a quoted string carrying a slash-star or star-slash pair is
  // refused whatever surrounds it, so the value a browser reads as text can
  // never be one this scan reads as a comment boundary (or the other way round).
  // Read on both the raw value (the string boundaries a browser uses) and the
  // decoded one (the text the remote-resource checks read); either reading is
  // enough, because this rule only ever refuses.
  if (raw.commentMarkerInString || scanCssText(decoded).commentMarkerInString) {
    return "comment-in-string";
  }

  // The remote-resource checks read the WHOLE decoded value — comments and
  // strings included, case folded, whitespace removed — so nothing can sit in a
  // part of the value one reading calls a comment and another does not.
  const flat = remoteCheckView(decoded);

  for (const [token, reason] of FORBIDDEN_TOKENS) {
    if (flat.includes(token)) return reason;
  }

  // `url(...)` targets, then the backstops that catch a URL shaped any other
  // way (`image-set("https://…")`, an unquoted remote string, …).
  for (let at = flat.indexOf("url("); at !== -1; at = flat.indexOf("url(", at + 1)) {
    const close = flat.indexOf(")", at + 4);
    if (close === -1) return "unterminated-url";
    const reason = urlTargetReason(flat.slice(at + 4, close));
    if (reason) return reason;
  }
  if (flat.includes("http:")) return "remote-url";
  if (flat.includes("https:")) return "remote-url";
  if (flat.includes("//")) return "protocol-relative-url";

  return null;
}

/**
 * Log one refused value, at most once per value hash per process. The value is
 * hashed and never printed: the line names the reason and nothing else.
 * @param {string} reason
 * @param {unknown} text
 */
function logRefusal(reason, text) {
  let key;
  try {
    key = `${reason}:${String(text).length}:${hashOf(String(text))}`;
  } catch {
    key = reason;
  }
  if (loggedRefusals.has(key)) return;
  loggedRefusals.add(key);
  console.warn(`[blog] custom CSS refused (${reason})`);
}

/** Small non-cryptographic digest of the value, for the log dedupe key only. */
function hashOf(text) {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h1 ^= text.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return `${h1.toString(16)}:${text.length}`;
}

/**
 * The CSS to render, or `""` (the page keeps its own styles and no custom
 * CSS). Never throws: any doubt about the value is `""`.
 * @param {unknown} text
 * @returns {string}
 */
export function safeBlogCss(text) {
  let reason;
  try {
    reason = blogCssRefusal(text);
  } catch {
    reason = "unreadable";
  }
  if (reason === null) return typeof text === "string" ? text : "";
  logRefusal(reason, text);
  return "";
}