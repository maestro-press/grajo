/**
 * The blog-wide settings the PUBLIC site renders, and the value each one has when nobody has set it
 * (116 R3).
 *
 * WHY A LIST. The `blog:settings` seal (the host-only publish seal module) records the values the
 * OWNER saved, one key at a time, never a re-read of `dashboard_settings` (which a contained bot can
 * write). On the first seal an owner action cannot have submitted every public key, so the keys it did
 * not submit are sealed at their CODE DEFAULT — the value `getBlogSettings` in
 * `servers/gateway/routes/blog-public.js` renders when the row is absent. That is why the defaults
 * here are the RENDERED values (a title, a mode), not "null": the seal must record what a visitor
 * would see, so a later bot write changes nothing.
 *
 * IMPORT-FREE, deliberately: the host seal, the dashboard settings sections and the public readers
 * all hash the same list, and none of them needs a key (or a database) to read it.
 */

/**
 * Every `blog_*` setting a public page, feed or registry response renders, with the value that
 * renders when no owner has saved anything. The keys are the FULL setting names (`blog_` prefix),
 * exactly as `dashboard_settings` stores them.
 */
export const PUBLIC_BLOG_SETTING_DEFAULTS = Object.freeze({
  blog_title: "Crow Blog",
  blog_tagline: "",
  blog_author: "",
  blog_theme: "dark",
  blog_custom_css: "",
  blog_listed: "false",
  blog_podcast_category: "Society & Culture",
  blog_podcast_type: "episodic",
  blog_podcast_owner_email: "",
  blog_podcast_cover_url: "",
  blog_podcast_language: "en",
  blog_songbook_on_index: "true",
  blog_theme_mode: "dark",
  blog_theme_serif: "true",
  blog_theme_blog_mode: "",
  blog_theme_dashboard_mode: "",
});

/** Every public blog setting key, in a stable order (the order the defaults were declared in). */
export const PUBLIC_BLOG_SETTING_KEYS = Object.freeze(Object.keys(PUBLIC_BLOG_SETTING_DEFAULTS));

/** Is this a public blog setting name? */
export function isPublicBlogSettingKey(key) {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(PUBLIC_BLOG_SETTING_DEFAULTS, key);
}

/**
 * The full map to render: every public key, the stored value when one was given, its CODE DEFAULT
 * otherwise. Keys outside the public list are dropped, so a stray row can never ride along inside a
 * sealed record.
 * @param {Record<string, string|null>|null|undefined} values
 * @returns {Record<string, string|null>}
 */
export function completePublicBlogSettings(values) {
  const out = {};
  for (const key of PUBLIC_BLOG_SETTING_KEYS) out[key] = PUBLIC_BLOG_SETTING_DEFAULTS[key];
  if (!values || typeof values !== "object") return out;
  for (const [key, value] of Object.entries(values)) {
    if (isPublicBlogSettingKey(key)) out[key] = value === undefined ? null : value;
  }
  return out;
}

/**
 * The `blog_*` entries of a row map, as the PURE-ERA reader hands them to `getBlogSettings` (an
 * install with no settings record yet renders its rows exactly as it always did).
 * @param {Record<string, string|null>|null|undefined} rowMap
 * @returns {Record<string, string|null>}
 */
export function publicBlogSettingRows(rowMap) {
  const out = {};
  if (!rowMap || typeof rowMap !== "object") return out;
  for (const [key, value] of Object.entries(rowMap)) {
    if (typeof key === "string" && key.startsWith("blog_")) out[key] = value === undefined ? null : value;
  }
  return out;
}