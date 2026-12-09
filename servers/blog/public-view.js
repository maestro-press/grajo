/**
 * The canonical PUBLIC VIEW of a blog post — one object holding exactly what the public site can
 * print for a row, and one digest over it.
 *
 * WHY ONE OBJECT. The public blog is Funnel-public, and `blog_posts` lives in crow.db, which every
 * contained bot can write. So the owner's publish seals a DIGEST of what the public pages show, and
 * every public reader re-computes that digest from the row it is about to render. If the object is a
 * hand-picked list of fields, a renderer that starts printing one more column escapes the seal by
 * construction (the field is printed, never hashed). Here the list is the object: `publicViewOf` is
 * the ONE place a printable field is named, every public renderer and feed is handed the object
 * rather than the row, and a new printed field therefore has to be added here — where it lands in
 * the digest too.
 *
 * WHAT IS IN IT. Every `blog_posts` column a public page, feed or figure reader reads:
 *   - the index / tag pages / case-study sections: id, slug, title, excerpt, author, tags,
 *     cover_image_key, published_at;
 *   - the post page and the song pages: content (and everything above);
 *   - the RSS and Atom feeds: slug, title, excerpt, author, published_at, tags;
 *   - the podcast feed: the same plus content (it parses `**Audio:**` and `**Duration:**` out of it)
 *     and cover_image_key (per-episode artwork);
 *   - the sitemap: slug, updated_at, published_at;
 *   - the chapter navigation and the setlist pages: slug, title, content, author.
 * `visibility` and `status` are carried as well: they are the two columns that decide whether a row
 * is public at all, so a flip of either is part of "what the owner published".
 *
 * `nostr_event_id` and `created_at` are deliberately NOT here: no public template, feed or figure
 * reader prints them, so hashing them would only make a seal go stale for nothing.
 *
 * This module imports nothing but node:crypto, so bot-loadable code (the blog server, which seals
 * through the host-only seam) can build a view without touching a key.
 */
import { createHash } from "node:crypto";

/**
 * The fields of the public view, in the one order that matters: `PUBLIC_VIEW_COLUMNS` is the SQL
 * column list a reader has to select to be able to compute the digest, so a reader that forgets a
 * field cannot render a post it cannot verify.
 */
export const PUBLIC_VIEW_FIELDS = Object.freeze([
  "id",
  "slug",
  "title",
  "content",
  "excerpt",
  "author",
  "tags",
  "cover_image_key",
  "visibility",
  "status",
  "published_at",
  "updated_at",
]);

/** The same list as a SQL select list (`SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts ...`). */
export const PUBLIC_VIEW_COLUMNS = PUBLIC_VIEW_FIELDS.join(", ");

/**
 * The view's columns as a select list for one table alias (`publicViewColumns("bp")` →
 * `bp.id, bp.slug, …`), for the readers that join `blog_posts` to something else.
 * @param {string} alias
 * @returns {string}
 */
export function publicViewColumns(alias) {
  const prefix = alias ? `${alias}.` : "";
  return PUBLIC_VIEW_FIELDS.map((field) => prefix + field).join(", ");
}

/** How deep a view may nest before canonicalisation refuses it (a flat object is all this needs). */
const MAX_DEPTH = 8;

/**
 * The canonical public view of one `blog_posts` row.
 *
 * Every field is present, always: a column the row does not carry is `null`, so the object's shape
 * (and therefore its digest) never depends on which columns a particular query selected.
 *
 * @param {object|null|undefined} row a `blog_posts` row (or any object with those fields)
 * @returns {Readonly<Record<string, string|number|null>>}
 */
export function publicViewOf(row) {
  const view = {};
  for (const field of PUBLIC_VIEW_FIELDS) {
    const value = row == null ? undefined : row[field];
    view[field] = value === undefined ? null : value;
  }
  return Object.freeze(view);
}

/**
 * `value` as canonical JSON: object keys sorted (recursively), no whitespace, arrays in order, and
 * every primitive exactly as `JSON.stringify` writes it, so the form is a function of the VALUE and
 * never of the text it arrived in. `undefined` and a non-finite number become `null` (which is what
 * `publicViewOf` already does for a missing column).
 */
function canonicalJson(value, depth = 0) {
  if (depth > MAX_DEPTH) throw new TypeError("a public view may not nest more than " + MAX_DEPTH + " deep");
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "[" + value.map((entry) => canonicalJson(entry, depth + 1)).join(",") + "]";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return "{" + keys
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key], depth + 1))
      .join(",") + "}";
  }
  return JSON.stringify(value);
}

/**
 * The seal's view digest: sha256 (hex) over the canonical JSON of the view.
 * @param {object} view a view from `publicViewOf`
 * @returns {string} 64 hex characters
 */
export function publicViewDigest(view) {
  return createHash("sha256").update(canonicalJson(view)).digest("hex");
}

/** The digest of a row's public view, without keeping the view around. */
export function publicViewDigestOf(row) {
  return publicViewDigest(publicViewOf(row));
}