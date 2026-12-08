/**
 * Guards for the blog settings a PUBLIC page or feed prints as a URL or an
 * address.
 *
 * Every `blog_*` value lives in `dashboard_settings`, and every contained bot
 * has `crow.db` bound read-write, so a value can be written by code that
 * bypasses the owner-only blog tools. The blog and its feeds are on Tailscale
 * Funnel and share an origin with the owner's dashboard, so a value is judged
 * BEFORE it is printed:
 *
 *   - a URL setting prints only an `http:` or `https:` URL. `javascript:`,
 *     `data:`, `file:`, a scheme-relative `//host` or a bare path prints
 *     NOTHING — the element that would carry it is omitted — and the value is
 *     never repaired into something that looks close. A print site that also
 *     accepts a path on this site (a song's recording) uses
 *     `safePublicUrlOrPath`, which admits a `/…` path and nothing else.
 *   - an address setting prints only a plain email shape.
 *
 * They return `""` for anything they cannot vouch for, so a print site is one
 * `|| ""` away from dropping the value, and none of them ever throws. The shape
 * check is an allowlist of the characters a URI can carry (or the characters an
 * address can carry), so a value with a space, a quote, a `<` or a control
 * character is omitted rather than escaped-and-hoped-for.
 *
 * @module public-setting-values
 */

/**
 * An absolute http(s) URL, in the characters RFC 3986 allows. Percent signs are
 * in the class, so a fully encoded URL passes; a space, a `"`, a `<`, a
 * backslash, a non-ASCII byte or a control character does not.
 */
const URL_TEXT = /^https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/i;

/**
 * A plain address: one `@`, a quoted or exotic local part or domain is not one.
 * The domain needs at least one dot and every label is 1-63 characters, so
 * `a@b` is not an address this code will print.
 */
const EMAIL_TEXT =
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * A same-origin path: one leading `/` and only the characters RFC 3986 allows.
 * A second `/` (another origin), a backslash (which a browser reads as `/`), a
 * space, a quote, a `<` and every control or non-ASCII character are outside
 * the class.
 */
const RELATIVE_PATH_TEXT = /^\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*$/;

/**
 * The URL to print, or `""` when the value is not an `http:`/`https:` URL.
 * A path on this site is not one: use `safePublicUrlOrPath` where a relative
 * path is legitimate.
 *
 * @param {unknown} value the stored setting
 * @returns {string}
 */
export function safePublicUrl(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > 2048) return "";
  if (!URL_TEXT.test(text)) return "";
  let url;
  try {
    url = new URL(text);
  } catch {
    return "";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "";
  // `http://` with no host is not a target, and `new URL` accepts some of them.
  if (!url.hostname) return "";
  return text;
}

/**
 * The URL to print for a value that is either an `http:`/`https:` URL or a path
 * on this site (`/blog/media/…`), and `""` for anything else.
 *
 * Some print sites legitimately hold either: a song's `**Audio:**` line names
 * a stored key (`storage:<key>`, which the caller turns into a `/blog/media/…`
 * path) or an absolute address. Both are bot-written content, so both are
 * judged here, and a `javascript:`, `data:`, `file:` or scheme-relative value
 * prints NOTHING — no element, no link — instead of being repaired.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function safePublicUrlOrPath(value) {
  const url = safePublicUrl(value);
  if (url) return url;
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > 2048) return "";
  // `//host` is another origin, and a backslash is a `/` to a browser, so
  // neither can be a path on this one.
  if (text.startsWith("//") || text.includes("\\")) return "";
  return RELATIVE_PATH_TEXT.test(text) ? text : "";
}

/**
 * The address to print, or `""` when the value is not a plain email shape.
 *
 * @param {unknown} value the stored setting
 * @returns {string}
 */
export function safePublicEmail(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.length > 254) return "";
  return EMAIL_TEXT.test(text) ? text : "";
}