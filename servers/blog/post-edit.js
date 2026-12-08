/**
 * The blog's ONE post-edit write path, shared by `crow_edit_post` (servers/blog/server.js) and the owner
 * CLI that republishes a converted case study (scripts/data-dashboard/publish-dashboard-post.mjs).
 *
 * It is the code that used to live inline in the tool, with no change in behaviour for the tool: the same
 * field-by-field UPDATE, the same excerpt regeneration when the body changes and no excerpt is given, the
 * same slug uniquifier, the same `updated_at` stamp, and the same three answers. Nothing here reads the
 * request, the actor or a policy; the caller does, exactly as before.
 *
 * ONE OPTION IS NEW, and only the CLI passes it: `refusePublished`. The tool's behaviour is unchanged (it
 * still edits a published post), while a caller that must never touch a live post asks for the guard, and
 * the guard is part of the STATEMENT — `WHERE id = ? AND status <> 'published'` — not a check made before
 * it. So a post published between the caller's own read and this write is not changed, and the answer is
 * `{ok: false, reason: "published"}` instead of a silent edit of a live page. That is the whole reason
 * this module exists: a guard read out of the row and then written back is a race, and this is not one.
 *
 * The slug is only ever written when the caller passes one: a caller that replaces a body keeps the post's
 * slug byte for byte, which is what a published (or soon to be published) URL depends on.
 *
 * THE CREATE PATH LIVES HERE TOO: `createBlogPost` is exactly the INSERT `crow_create_post` runs (the same
 * slug uniquifier, the same columns, the same defaults — `visibility` falls back to `private`, `author` to the
 * `blog_author` setting, the excerpt is generated from the body), lifted out so the owner CLI that republishes
 * a converted case study can create the draft a study with no post now gets. It writes NO `status`: the column
 * default makes the new row a draft, which is the blog's own rule for a new post and not something a caller
 * can ask for. The tool's behaviour is unchanged — it calls this and prints the same four lines.
 */
import { generateExcerpt, generateSlug } from "./renderer.js";

/**
 * The slug a post may take: the requested one, else the first free `-2`, `-3`, … suffix.
 *
 * @param {{execute: Function}} db
 * @param {string} slug
 * @param {number} [excludeId] the post being edited (it may keep its own slug)
 * @returns {Promise<string>}
 */
export async function uniqueSlug(db, slug, excludeId) {
  let candidate = slug;
  let suffix = 2;
  for (;;) {
    const existing = await db.execute({
      sql: excludeId
        ? "SELECT id FROM blog_posts WHERE slug = ? AND id != ?"
        : "SELECT id FROM blog_posts WHERE slug = ?",
      args: excludeId ? [candidate, excludeId] : [candidate],
    });
    if (existing.rows.length === 0) return candidate;
    candidate = `${slug}-${suffix++}`;
  }
}

/**
 * Create one post: the INSERT `crow_create_post` runs.
 *
 * The slug is the requested one (else `generateSlug(title)`) made unique by the same `uniqueSlug` the edit
 * path uses; the excerpt is the caller's or generated from the body; the author is the caller's, else the
 * `blog_author` setting, else none; the visibility is the caller's or `private`. Nothing else is written, so
 * the row is whatever the table's own defaults make it — a `draft`.
 *
 * @param {{execute: Function}} db
 * @param {{title: string, content: string, slug?: string, excerpt?: string, author?: string,
 *   tags?: string, cover_image_key?: string, visibility?: string}} input
 * @returns {Promise<{id: number, slug: string, title: string, excerpt: string, author: string|null,
 *   visibility: string}>} the row as it was written
 */
export async function createBlogPost(db, input = {}) {
  const { title, content } = input;
  const baseSlug = input.slug || generateSlug(title);
  const finalSlug = await uniqueSlug(db, baseSlug);
  const finalExcerpt = input.excerpt || generateExcerpt(content);

  // Author fallback: explicit param > blog_author setting > null
  let finalAuthor = input.author || null;
  if (!finalAuthor) {
    const authorSetting = await db.execute({
      sql: "SELECT value FROM dashboard_settings WHERE key = 'blog_author'",
      args: [],
    });
    if (authorSetting.rows.length > 0 && authorSetting.rows[0].value) {
      finalAuthor = authorSetting.rows[0].value;
    }
  }

  const visibility = input.visibility || "private";
  const result = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, author, tags, cover_image_key, visibility)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      finalSlug, title, content, finalExcerpt, finalAuthor, input.tags || null,
      input.cover_image_key || null, visibility,
    ],
  });

  return {
    id: Number(result.lastInsertRowid),
    slug: finalSlug,
    title,
    excerpt: finalExcerpt,
    author: finalAuthor,
    visibility,
  };
}

/** Every field the edit path knows, in the order the tool's own answer lists them. */
const FIELD_ORDER = Object.freeze([
  "title", "content", "slug", "excerpt", "author", "tags", "cover_image_key", "visibility",
]);

/**
 * Update one post. Only the fields present in `input` are written (an `undefined` field is left alone),
 * which is the tool's contract and the reason a body-only edit cannot move a title, a slug or a status.
 *
 * @param {{execute: Function}} db
 * @param {{id: number, title?: string, content?: string, slug?: string, excerpt?: string,
 *   author?: string, tags?: string, cover_image_key?: string, visibility?: string}} input
 * @param {{refusePublished?: boolean}} [options] the guard above; off for `crow_edit_post`
 * @returns {Promise<{ok: true, id: number, changedFields: string[]} |
 *   {ok: false, reason: "not_found"|"no_changes"|"published"|"not_written"}>}
 */
export async function editBlogPost(db, input, { refusePublished = false } = {}) {
  const { id } = input;
  const existing = await db.execute({ sql: "SELECT * FROM blog_posts WHERE id = ?", args: [id] });
  if (existing.rows.length === 0) return { ok: false, reason: "not_found" };

  const updates = [];
  const args = [];
  const changedFields = [];
  if (input.title !== undefined) { updates.push("title = ?"); args.push(input.title); changedFields.push("title"); }
  if (input.content !== undefined) {
    updates.push("content = ?");
    args.push(input.content);
    changedFields.push("content");
    // The tool's own rule: a new body regenerates the excerpt unless the caller supplies one below.
    if (!input.excerpt) {
      updates.push("excerpt = ?");
      args.push(generateExcerpt(input.content));
    }
  }
  if (input.slug !== undefined) {
    const finalSlug = await uniqueSlug(db, input.slug, id);
    updates.push("slug = ?");
    args.push(finalSlug);
    changedFields.push("slug");
  }
  if (input.excerpt !== undefined) { updates.push("excerpt = ?"); args.push(input.excerpt); changedFields.push("excerpt"); }
  if (input.author !== undefined) { updates.push("author = ?"); args.push(input.author); changedFields.push("author"); }
  if (input.tags !== undefined) { updates.push("tags = ?"); args.push(input.tags); changedFields.push("tags"); }
  if (input.cover_image_key !== undefined) {
    updates.push("cover_image_key = ?");
    args.push(input.cover_image_key);
    changedFields.push("cover_image_key");
  }
  if (input.visibility !== undefined) {
    updates.push("visibility = ?");
    args.push(input.visibility);
    changedFields.push("visibility");
  }

  if (updates.length === 0) return { ok: false, reason: "no_changes" };

  updates.push("updated_at = datetime('now')");
  args.push(id);

  // THE GUARD IS THE WHERE CLAUSE, never a read followed by a write: a post that went live between the
  // caller's check and this statement matches no row, so it is not edited at all.
  const where = refusePublished ? "id = ? AND status <> 'published'" : "id = ?";
  const result = await db.execute({ sql: `UPDATE blog_posts SET ${updates.join(", ")} WHERE ${where}`, args });

  if (refusePublished && Number(result.rowsAffected ?? 0) === 0) {
    // Nothing matched: either the row is gone, or it is published now. Read it back to say which.
    const after = await db.execute({ sql: "SELECT status FROM blog_posts WHERE id = ?", args: [id] });
    if (after.rows.length === 0) return { ok: false, reason: "not_found" };
    if (String(after.rows[0].status) === "published") return { ok: false, reason: "published" };
    return { ok: false, reason: "not_written" };
  }

  return { ok: true, id, changedFields: FIELD_ORDER.filter((field) => changedFields.includes(field)) };
}

export default editBlogPost;