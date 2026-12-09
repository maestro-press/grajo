/**
 * Crow Blog MCP Server
 *
 * Lightweight blogging platform with Markdown rendering, RSS feeds,
 * theme customization, and export to static site generators.
 *
 * Factory function: createBlogServer(dbPath?)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createDbClient, sanitizeFtsQuery, escapeLikePattern } from "../db.js";
import { generateSlug, generateExcerpt } from "./renderer.js";
import { generateToken, validateToken, shouldSkipGates } from "../shared/confirm.js";
import { createNotification } from "../shared/notifications.js";
import { parseChordPro, transposeAst, renderChordProHtml, extractChords, isChordPro, parseSongMeta } from "./chordpro.js";
import { getChordDiagram } from "./chord-diagrams.js";
import { actorFromEnv, isOwner, resolveCallActor } from "../research/actor.js";
import { callCredential, isOwnerCallCredential } from "../gateway/call-credential.js";
import { isOperatorVoice } from "../shared/project-share-scope.js";
import { blogCssRefusal } from "../gateway/routes/blog-css.js";
import { guardBlogServer } from "./bot-owner-only.js";
import { editBlogPost, uniqueSlug, createBlogPost } from "./post-edit.js";
import { refusal } from "../shared/refusal.js";
import { PUBLIC_VIEW_COLUMNS } from "./public-view.js";
import { collectChartBindingsDetailed } from "./chart-bindings.js";
import {
  blogPublishSealInstalled,
  blogSettingsSealInstalled,
  publicBlogSettingsSealedView,
  sealPublicBlogSettingsSealed,
  sealPublicPostSealed,
  withdrawPublicPostSealed,
} from "../shared/blog-publish-seam.js";

/**
 * The one model-facing line a blog server without the publish seal answers (116 R1). It is not
 * owner-facing copy: it tells the model where publishing actually works instead of letting it retry a
 * write this process cannot seal.
 */
const NO_PUBLISH_SEAL = refusal({
  what: "Publish refused",
  why: "publishing needs the Crow dashboard or the gateway connection",
});

/**
 * The line a public-setting write is refused with (116 R2/R4) — the SAME answer for both halves of the
 * rule: a process that holds no seal (a stdio server: a setting it wrote could never be one the public
 * pages render, since they fall back to the code defaults for anything unsealed) and a caller that is
 * not a positive owner (a peer, a door token, an unmarked caller). Model-facing only.
 */
const NO_SETTINGS_SEAL = refusal({
  what: "Settings refused",
  why: "changing the public blog's settings needs the Crow dashboard or the gateway connection",
});

/**
 * The one model-facing line a non-owner's publish gets (116 R4), in EVERY era: pre-era, converted, or a
 * process that holds no seal at all. It says who can publish and where, so the model stops retrying a
 * write Crow will never make for it. Nothing is written when it is answered.
 */
export const OWNER_PUBLISH_ONLY =
  "Only the owner can publish a post: ask them to publish it from the Blog page in the Crow dashboard.";

/**
 * The model-facing note a publish appends when the seal could NOT bind some of the post's chart
 * sections (#355). ONE fixed machine reason per section (`other-project`, `shared-dataset`,
 * `project-mismatch`, `unresolvable`), with the section id and the case-study id, so the bot can tell
 * the owner exactly which chart will draw nothing and why. Empty when every section bound.
 * @param {Array<{sectionId: number, caseStudyId: number, reason: string}>} unbound
 * @returns {string}
 */
export function unboundChartNote(unbound) {
  if (!Array.isArray(unbound) || unbound.length === 0) return "";
  const items = unbound.map((u) => `section ${u.sectionId} (case study ${u.caseStudyId}): ${u.reason}`);
  return `\n\nChart sections not bound to a dataset, so they will draw nothing: ${items.join("; ")}.`;
}

/**
 * Turn a post's publish seal `withdrawn` BEFORE its row stops being public (116 R1). Withdrawing
 * needs no key of its own, so this is a no-op in a process that holds no seal; a ledger that cannot
 * be written is logged and the row is still taken off the site (a draft row serves nothing, and a
 * ledger that cannot be read refuses every post anyway).
 */
function withdrawBeforeRowChange(id) {
  try {
    withdrawPublicPostSealed(id);
  } catch (err) {
    console.warn(`[blog] post ${id}: the publish seal could not be withdrawn (${err?.code || err?.message || err}); the row is still being taken off the public site`);
  }
}

/**
 * Is this ACTOR a POSITIVE owner? The actor question alone: `isOwner` (the gateway's owner mounts, the
 * internal owner writes) or the frozen operator-voice actor. A peer, an unknown/unmarked caller and
 * every bot are NOT the owner (116 R3). `ownerCall` below is what a tool asks: it puts the call's own
 * credential first.
 */
function isSealingOwner(actor) {
  return isOwner(actor) || isOperatorVoice(actor);
}

/**
 * Is THIS CALL the owner's — the per-call decision every publish and public-setting write asks
 * (116 R4)?
 *
 * 1. A credential the gateway VERIFIED for this request decides positively: the operator's full local
 *    MCP token, or the operator's own OAuth client (`isOwnerCallCredential`). Nothing a caller sends
 *    (a header, `_meta`, a tool argument) can produce that mark — it is built server-side from the
 *    verified credential alone.
 * 2. A credential that is NOT the owner's — a path-scoped door token, a paired instance's bearer — is
 *    never the owner, whatever actor this server was built with. This is what closes the mount-actor
 *    hole: the gateway's `/blog-mcp` mount is built with whatever actor the process env names, and a
 *    per-call narrowing must be able to take ownership away, never leave it to the mount.
 * 3. With NO credential mark at all — an in-process mount (the tool router, the operator's own voice
 *    turn), a stdio spawn, a test — nothing narrowed the call, so the resolved actor answers, as it
 *    always has. The gateway's `/blog-mcp` mount resolves to `unknown` there (its env names no actor),
 *    so this fallback grants nothing by itself.
 */
function ownerCall(extra, baseActor, resolveActor) {
  if (isOwnerCallCredential(extra)) return true;
  if (callCredential(extra)) return false;
  return isSealingOwner(resolveActor(baseActor, extra));
}

/**
 * Seal the PUBLIC blog settings after an owner write (the gateway's own blog server only — a stdio
 * server refuses before writing, see NO_SETTINGS_SEAL). `submitted` is exactly the key/value map the
 * tool wrote; the seal carries every other key forward from its verified record (never from a row), so
 * a bot's write to an untouched key can never be blessed (116 R3). A seal that cannot be written is
 * logged and the public pages then render the code defaults, which is the one outcome a bot cannot
 * influence.
 */
function sealPublicSettingUpdates(submitted) {
  try {
    sealPublicBlogSettingsSealed(submitted);
  } catch (err) {
    console.warn(`[blog] the public settings could not be sealed (${err?.code || err?.message || err}); public pages render the code defaults`);
  }
}

export function createBlogServer(dbPath, options = {}) {
  const server = new McpServer(
    { name: "crow-blog", version: "0.1.0" },
    options.instructions ? { instructions: options.instructions } : undefined
  );

  const db = createDbClient(dbPath);

  // Who is calling, exactly as the projects, memory, storage and sharing servers resolve it: the
  // construction-time base actor (a stdio server's process env, or the actor the gateway built the
  // server with) is fixed here, and each call may only narrow it.
  const baseActor = options.baseActor || actorFromEnv(process.env);
  // The OWNER question for one call (116 R4): the gateway's verified credential first, the mount's
  // actor only when the call carried no credential mark at all. So a per-call narrowing can take
  // ownership away, and the mount's base actor alone never makes a call the owner. See `ownerCall`.
  const callIsOwner = (extra) => ownerCall(extra, baseActor, resolveCallActor);
  // Read by tests (and the callers that build this server): who is calling.
  server.blog = { actor: baseActor };

  // Every post, song and setting tool of this server is owner-only for a bot (servers/blog/
  // bot-owner-only.js): the wrapper is installed on `server.tool` BEFORE the registrations below, so
  // each handler checks the call's actor first and a bot never reaches one. It does not move a
  // registration, so the order below stays the contract it is.
  guardBlogServer(server, { baseActor, onCallActor: options.onCallActor });

  // The slug uniquifier is the edit path's own (`servers/blog/post-edit.js`), shared with
  // `crow_edit_post` and the owner CLI that republishes a converted case study: one rule, one place.
  // --- crow_create_post ---
  server.tool(
    "crow_create_post",
    "Create a new blog post draft",
    {
      title: z.string().max(500).describe("Post title"),
      content: z.string().max(50000).describe("Markdown content"),
      slug: z.string().max(100).optional().describe("Custom URL slug (auto-generated from title if omitted)"),
      excerpt: z.string().max(1000).optional().describe("Short excerpt (auto-generated if omitted)"),
      author: z.string().max(200).optional().describe("Author name"),
      tags: z.string().max(500).optional().describe("Comma-separated tags"),
      cover_image_key: z.string().max(500).optional().describe("S3 key for cover image"),
      visibility: z.enum(["private", "public", "peers"]).optional().describe("Post visibility (default: private)"),
    },
    async ({ title, content, slug, excerpt, author, tags, cover_image_key, visibility }) => {
      // The INSERT itself is `servers/blog/post-edit.js`, shared with the owner CLI that republishes a
      // converted case study: the same columns, the same slug uniquifier, the same defaults, and no
      // `status` (the column default makes the row a draft). This tool's behaviour is unchanged.
      const created = await createBlogPost(db, {
        title, content, slug, excerpt, author, tags, cover_image_key, visibility,
      });

      return {
        content: [{
          type: "text",
          text: `Created draft: "${title}"\nID: ${created.id}\nSlug: ${created.slug}\nVisibility: ${created.visibility}\n\nUse crow_publish_post to make it live.`,
        }],
      };
    }
  );

  // --- crow_edit_post ---
  server.tool(
    "crow_edit_post",
    "Update an existing blog post",
    {
      id: z.number().describe("Post ID"),
      title: z.string().max(500).optional().describe("New title"),
      content: z.string().max(50000).optional().describe("New markdown content"),
      slug: z.string().max(100).optional().describe("New slug"),
      excerpt: z.string().max(1000).optional().describe("New excerpt"),
      author: z.string().max(200).optional().describe("Author name"),
      tags: z.string().max(500).optional().describe("Comma-separated tags"),
      cover_image_key: z.string().max(500).optional().describe("S3 key for cover image"),
      visibility: z.enum(["private", "public", "peers"]).optional(),
    },
    async ({ id, title, content, slug, excerpt, author, tags, cover_image_key, visibility }) => {
      // The write itself is `servers/blog/post-edit.js`, shared with the owner CLI that republishes a
      // converted case study: the same UPDATE, the same excerpt rule, the same answer. That CLI asks for the
      // `refusePublished` guard (it must never touch a published post); this tool's behaviour is unchanged.
      const edited = await editBlogPost(db, {
        id, title, content, slug, excerpt, author, tags, cover_image_key, visibility,
      });
      if (!edited.ok) {
        if (edited.reason === "not_found") {
          return { content: [{ type: "text", text: `Post ${id} not found. Use crow_list_posts to see available posts.` }], isError: true };
        }
        if (edited.reason === "no_changes") {
          return { content: [{ type: "text", text: "No changes provided. Pass at least one field to update (title, content, tags, slug, excerpt, author, visibility, cover_image_key)." }] };
        }
        return { content: [{ type: "text", text: `Post ${id} was not updated (${edited.reason}).` }], isError: true };
      }

      // The row changed, so a seal taken over it no longer matches: the ledger is told rather than left
      // claiming a live post every public reader would refuse by digest (116 R1). Republishing re-seals.
      withdrawBeforeRowChange(id);

      return { content: [{ type: "text", text: `Updated post ${id}: ${edited.changedFields.join(", ")}.` }] };
    }
  );

  // --- crow_publish_post ---
  server.tool(
    "crow_publish_post",
    "Publish a blog post (sets status to published and records timestamp). Returns a preview and confirmation token on first call; pass the token back to execute.",
    {
      id: z.number().describe("Post ID"),
      confirm_token: z.string().max(100).describe('Confirmation token — pass "" on first call to get a preview, then pass the returned token to execute'),
    },
    async ({ id, confirm_token }, extra) => {
      // PUBLISHING IS THE OWNER'S ACT, IN EVERY ERA (116 R4). Any caller that is not a POSITIVE owner —
      // a bot, a peer, a door token, an unmarked gateway caller — writes NOTHING and is told where
      // publishing works. The check runs before the row is even read, so a refused publish answers the
      // same line whatever the id names.
      if (!callIsOwner(extra)) {
        return { content: [{ type: "text", text: OWNER_PUBLISH_ONLY }], isError: true };
      }
      // The seal is installed only in a process that holds the instance key (the gateway, at boot), so
      // an owner's stdio blog server — their own spawn — has no way to record that they published this
      // post, and a post it published could never be served by a reader that checks the seal.
      if (!blogPublishSealInstalled()) {
        return { content: [{ type: "text", text: NO_PUBLISH_SEAL }], isError: true };
      }
      const existing = await db.execute({ sql: "SELECT * FROM blog_posts WHERE id = ?", args: [id] });
      if (existing.rows.length === 0) {
        return { content: [{ type: "text", text: `Post ${id} not found. Use crow_list_posts to see available posts.` }], isError: true };
      }
      const post = existing.rows[0];

      if (!shouldSkipGates()) {
        if (confirm_token) {
          if (!validateToken(confirm_token, "publish_post", id)) {
            return { content: [{ type: "text", text: "Invalid or expired confirmation token. Pass confirm_token: \"\" to get a new preview." }], isError: true };
          }
        } else {
          const token = generateToken("publish_post", id);
          return {
            content: [{
              type: "text",
              text: `⚠️ This will publish:\n  Post #${post.id}: "${post.title}" (${post.visibility})\n\nThis will make the post ${post.visibility === "public" ? `publicly accessible at /blog/${post.slug}` : `visible to ${post.visibility} audience`}.\nTo proceed, call again with confirm_token: "${token}"`,
            }],
          };
        }
      }

      await db.execute({
        sql: "UPDATE blog_posts SET status = 'published', published_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
        args: [id],
      });

      // The sections the seal could NOT bind (a chart the project tie refused: see
      // `servers/blog/chart-bindings.js`). Model-facing only: the owner is told nothing new on any page,
      // but the bot that published can say which charts will draw nothing and why.
      let unbound = [];
      {
        // SEAL WHAT THE PUBLIC PAGE WILL PRINT, from the row AS THE PUBLISH LEFT IT — the same canonical
        // object, and therefore the same digest, that every public reader recomputes. The chart bindings
        // are collected from the same moment, so a section repointed afterwards draws nothing (116 R2).
        // A publish that cannot be sealed is undone: "published" and "sealed" are one state, never two.
        const sealed = await db.execute({ sql: `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE id = ?`, args: [id] });
        try {
          const collected = await collectChartBindingsDetailed(db, sealed.rows[0]?.content);
          const outcome = sealPublicPostSealed(sealed.rows[0], { charts: collected.charts });
          unbound = [...collected.unbound, ...(outcome?.unbound || [])];
        } catch (err) {
          await db.execute({
            sql: "UPDATE blog_posts SET status = ?, published_at = ? WHERE id = ?",
            args: [post.status, post.published_at, id],
          });
          return {
            content: [{
              type: "text",
              text: refusal({
                what: `Post ${id} was not published`,
                why: `Crow could not seal it (${err?.code || err?.message || err}), so the public site would not serve it`,
                next: "publish it again from the Crow dashboard, or check that this instance's secrets directory is readable",
              }),
            }],
            isError: true,
          };
        }
      }

      try {
        await createNotification(db, {
          title: `Published: ${post.title}`,
          type: "media",
          source: "blog",
          action_url: `/blog/${post.slug}`,
        });
      } catch {}

      return {
        content: [{ type: "text", text: `Published! ${post.visibility === "public" ? `View at /blog/${post.slug}` : `Visibility: ${post.visibility} (change to "public" to make it accessible at /blog/${post.slug})`}` + unboundChartNote(unbound) }],
      };
    }
  );

  // --- crow_unpublish_post ---
  server.tool(
    "crow_unpublish_post",
    "Revert a published post to draft status",
    {
      id: z.number().describe("Post ID"),
    },
    async ({ id }) => {
      const existing = await db.execute({ sql: "SELECT id FROM blog_posts WHERE id = ?", args: [id] });
      if (existing.rows.length === 0) {
        return { content: [{ type: "text", text: `Post ${id} not found. Use crow_list_posts to see available posts.` }], isError: true };
      }
      // The ledger goes first: a crash between the two leaves the post unserved, never live-but-unsealed.
      withdrawBeforeRowChange(id);
      await db.execute({
        sql: "UPDATE blog_posts SET status = 'draft', updated_at = datetime('now') WHERE id = ?",
        args: [id],
      });
      return { content: [{ type: "text", text: `Post ${id} reverted to draft.` }] };
    }
  );

  // --- crow_list_posts ---
  server.tool(
    "crow_list_posts",
    "List blog posts with filtering",
    {
      status: z.enum(["draft", "published", "archived"]).optional().describe("Filter by status"),
      tag: z.string().max(200).optional().describe("Filter by tag"),
      search: z.string().max(500).optional().describe("Full-text search"),
      limit: z.number().min(1).max(100).optional().describe("Max results (default 20)"),
    },
    async ({ status, tag, search, limit }) => {
      let sql, args;

      if (search) {
        const safeQuery = sanitizeFtsQuery(search);
        if (!safeQuery) {
          return { content: [{ type: "text", text: "Invalid search query." }], isError: true };
        }
        sql = `SELECT p.id, p.slug, p.title, p.status, p.visibility, p.tags, p.published_at, p.created_at
               FROM blog_posts p JOIN blog_posts_fts fts ON p.id = fts.rowid
               WHERE fts.blog_posts_fts MATCH ?`;
        args = [safeQuery];
        if (status) { sql += " AND p.status = ?"; args.push(status); }
      } else {
        sql = "SELECT id, slug, title, status, visibility, tags, published_at, created_at FROM blog_posts WHERE 1=1";
        args = [];
        if (status) { sql += " AND status = ?"; args.push(status); }
      }

      if (tag) {
        const escaped = escapeLikePattern(tag);
        sql += " AND tags LIKE ? ESCAPE '\\'";
        args.push(`%${escaped}%`);
      }

      sql += " ORDER BY created_at DESC LIMIT ?";
      args.push(limit || 20);

      const result = await db.execute({ sql, args });

      if (result.rows.length === 0) {
        return { content: [{ type: "text", text: "No posts found." }] };
      }

      const lines = result.rows.map((r) => {
        const statusIcon = r.status === "published" ? "[published]" : `[${r.status}]`;
        const vis = r.visibility !== "private" ? ` (${r.visibility})` : "";
        const date = r.published_at || r.created_at;
        return `- #${r.id} ${statusIcon}${vis} ${r.title}\n  /${r.slug} | ${r.tags || "no tags"} | ${date}`;
      });

      return { content: [{ type: "text", text: `${result.rows.length} post(s):\n\n${lines.join("\n")}` }] };
    }
  );

  // --- crow_get_post ---
  server.tool(
    "crow_get_post",
    "Get full blog post by ID or slug",
    {
      id: z.number().optional().describe("Post ID"),
      slug: z.string().max(100).optional().describe("Post slug"),
    },
    async ({ id, slug }) => {
      if (!id && !slug) {
        return { content: [{ type: "text", text: "Provide either id or slug." }], isError: true };
      }

      const result = await db.execute({
        sql: id ? "SELECT * FROM blog_posts WHERE id = ?" : "SELECT * FROM blog_posts WHERE slug = ?",
        args: [id || slug],
      });

      if (result.rows.length === 0) {
        return { content: [{ type: "text", text: `Post not found. Use crow_list_posts to see available posts.` }], isError: true };
      }

      const p = result.rows[0];
      return {
        content: [{
          type: "text",
          text: `# ${p.title}\n\nID: ${p.id} | Slug: ${p.slug} | Status: ${p.status} | Visibility: ${p.visibility}\nAuthor: ${p.author || "unset"} | Tags: ${p.tags || "none"}\nCreated: ${p.created_at} | Published: ${p.published_at || "not yet"}\n\n---\n\n${p.content}`,
        }],
      };
    }
  );

  // --- crow_delete_post ---
  server.tool(
    "crow_delete_post",
    "Permanently delete a blog post. This cannot be undone — use crow_unpublish_post to revert to draft instead. Returns a preview and confirmation token on first call; pass the token back to execute.",
    {
      id: z.number().describe("Post ID"),
      confirm_token: z.string().max(100).describe('Confirmation token — pass "" on first call to get a preview, then pass the returned token to execute'),
    },
    async ({ id, confirm_token }) => {
      const existing = await db.execute({ sql: "SELECT * FROM blog_posts WHERE id = ?", args: [id] });
      if (existing.rows.length === 0) {
        return { content: [{ type: "text", text: `Post ${id} not found. Use crow_list_posts to see available posts.` }], isError: true };
      }
      const post = existing.rows[0];

      if (!shouldSkipGates()) {
        if (confirm_token) {
          if (!validateToken(confirm_token, "delete_post", id)) {
            return { content: [{ type: "text", text: "Invalid or expired confirmation token. Pass confirm_token: \"\" to get a new preview." }], isError: true };
          }
        } else {
          const token = generateToken("delete_post", id);
          return {
            content: [{
              type: "text",
              text: `⚠️ This will permanently delete:\n  Post #${post.id}: "${post.title}" (${post.status}, ${post.visibility})\n\nThis cannot be undone. Use crow_unpublish_post to revert to draft instead.\nTo proceed, call again with confirm_token: "${token}"`,
            }],
          };
        }
      }

      // A published post's seal is withdrawn before the row goes, so the record of it being public ends
      // with the post rather than outliving it.
      if (post.status === "published") withdrawBeforeRowChange(id);
      await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [id] });
      return { content: [{ type: "text", text: `Deleted post ${id}.` }] };
    }
  );

  // --- crow_share_post ---
  server.tool(
    "crow_share_post",
    "Share a blog post with a Crow peer via P2P",
    {
      id: z.number().describe("Post ID to share"),
      contact: z.string().max(200).describe("Crow ID or display name of recipient"),
    },
    async ({ id, contact }) => {
      const post = await db.execute({ sql: "SELECT id, title FROM blog_posts WHERE id = ?", args: [id] });
      if (post.rows.length === 0) {
        return { content: [{ type: "text", text: `Post ${id} not found. Use crow_list_posts to see available posts.` }], isError: true };
      }

      // Look up contact
      const contactResult = await db.execute({
        sql: "SELECT id FROM contacts WHERE crow_id = ? OR display_name = ?",
        args: [contact, contact],
      });
      if (contactResult.rows.length === 0) {
        return { content: [{ type: "text", text: `Contact "${contact}" not found. Use crow_list_contacts to see available peers.` }], isError: true };
      }

      const contactId = contactResult.rows[0].id;
      await db.execute({
        sql: `INSERT INTO shared_items (contact_id, share_type, item_id, permissions, direction, delivery_status)
              VALUES (?, 'blog_post', ?, 'read', 'sent', 'pending')`,
        args: [contactId, id],
      });

      return {
        content: [{ type: "text", text: `Shared "${post.rows[0].title}" with ${contact}. Delivery: pending.` }],
      };
    }
  );

  // --- crow_export_blog ---
  server.tool(
    "crow_export_blog",
    "Export published posts as Hugo or Jekyll-compatible markdown files",
    {
      format: z.enum(["hugo", "jekyll"]).optional().describe("Export format (default: hugo)"),
    },
    async ({ format }) => {
      const fmt = format || "hugo";
      const posts = await db.execute({
        sql: "SELECT * FROM blog_posts WHERE status = 'published' ORDER BY published_at DESC",
        args: [],
      });

      if (posts.rows.length === 0) {
        return { content: [{ type: "text", text: "No published posts to export." }] };
      }

      // Look up default author for posts without an explicit author
      let defaultAuthor = "";
      const authorSetting = await db.execute({
        sql: "SELECT value FROM dashboard_settings WHERE key = 'blog_author'",
        args: [],
      });
      if (authorSetting.rows.length > 0 && authorSetting.rows[0].value) {
        defaultAuthor = authorSetting.rows[0].value;
      }

      const files = posts.rows.map((p) => {
        const date = (p.published_at || p.created_at).split(" ")[0];
        const tags = (p.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
        const exportAuthor = p.author || defaultAuthor;

        let frontmatter;
        if (fmt === "hugo") {
          frontmatter = `---\ntitle: "${p.title}"\ndate: ${p.published_at || p.created_at}\nslug: "${p.slug}"\ntags: [${tags.map(t => `"${t}"`).join(", ")}]\nauthor: "${exportAuthor}"\ndraft: false\n---\n\n`;
        } else {
          frontmatter = `---\nlayout: post\ntitle: "${p.title}"\ndate: ${p.published_at || p.created_at}\ntags: [${tags.map(t => `"${t}"`).join(", ")}]\nauthor: "${exportAuthor}"\n---\n\n`;
        }

        const filename = fmt === "jekyll" ? `${date}-${p.slug}.md` : `${p.slug}.md`;
        const dir = fmt === "hugo" ? "content/posts/" : "_posts/";

        return `### ${dir}${filename}\n\`\`\`markdown\n${frontmatter}${p.content}\n\`\`\``;
      });

      return {
        content: [{
          type: "text",
          text: `Exported ${posts.rows.length} post(s) for ${fmt}:\n\n${files.join("\n\n")}`,
        }],
      };
    }
  );

  // --- crow_blog_settings ---
  server.tool(
    "crow_blog_settings",
    "Get or update blog settings (title, tagline, author, theme, podcast config)",
    {
      action: z.enum(["get", "set"]).describe("Get or set settings"),
      title: z.string().max(200).optional().describe("Blog title"),
      tagline: z.string().max(500).optional().describe("Blog tagline/description"),
      author: z.string().max(200).optional().describe("Default author name"),
      theme: z.enum(["dark", "light", "serif"]).optional().describe("Blog theme (deprecated — use theme_mode/theme_serif instead)"),
      theme_mode: z.enum(["dark", "light"]).optional().describe("Global color mode"),
      theme_serif: z.boolean().optional().describe("Enable serif headings (Fraunces font)"),
      theme_blog_mode: z.enum(["dark", "light", ""]).optional().describe("Blog color mode override (empty = use global)"),
      podcast_category: z.string().max(200).optional().describe("iTunes category (e.g. 'Technology', 'Society & Culture > Philosophy')"),
      podcast_type: z.enum(["episodic", "serial"]).optional().describe("iTunes show type: episodic (newest first) or serial (oldest first)"),
      podcast_owner_email: z.string().max(200).optional().describe("Podcast owner email (required by Apple Podcasts)"),
      podcast_cover_url: z.string().max(1000).optional().describe("Podcast cover image URL (1400x1400 to 3000x3000 JPEG/PNG)"),
      podcast_language: z.string().max(10).optional().describe("Podcast language code (e.g. 'en', 'es', 'fr')"),
      songbook_on_index: z.boolean().optional().describe("Show songbook posts on the main blog index (default: true)"),
    },
    async ({ action, title, tagline, author, theme, theme_mode, theme_serif, theme_blog_mode, podcast_category, podcast_type, podcast_owner_email, podcast_cover_url, podcast_language, songbook_on_index }, extra) => {
      if (action === "get") {
        // 116 R3: report the SEALED values when a verified record exists (what the public site
        // renders), never a row a bot wrote. With no record yet, the rows answer as they always did.
        const settings = {};
        const sealed = publicBlogSettingsSealedView();
        if (sealed && sealed.values) {
          for (const [key, value] of Object.entries(sealed.values)) settings[key.replace("blog_", "")] = value;
        } else {
          const result = await db.execute({
            sql: "SELECT key, value FROM dashboard_settings WHERE key LIKE 'blog_%'",
            args: [],
          });
          for (const r of result.rows) {
            settings[r.key.replace("blog_", "")] = r.value;
          }
        }
        const effectiveMode = settings.theme_mode || "dark";
        const serif = settings.theme_serif !== "false";
        let text = `Blog Settings:\n  Title: ${settings.title || "Crow Blog"}\n  Tagline: ${settings.tagline || ""}\n  Author: ${settings.author || ""}\n  Songbook on index: ${settings.songbook_on_index !== "false" ? "yes" : "no"}`;
        text += `\n\nTheme:\n  Mode: ${effectiveMode}\n  Serif: ${serif ? "on" : "off"}`;
        if (settings.theme_blog_mode) text += `\n  Blog override: ${settings.theme_blog_mode}`;
        if (settings.podcast_category || settings.podcast_type || settings.podcast_owner_email || settings.podcast_cover_url || settings.podcast_language) {
          text += `\n\nPodcast Settings:\n  Category: ${settings.podcast_category || "Society & Culture"}\n  Type: ${settings.podcast_type || "episodic"}\n  Owner Email: ${settings.podcast_owner_email || "(not set)"}\n  Cover Image: ${settings.podcast_cover_url || "(not set)"}\n  Language: ${settings.podcast_language || "en"}`;
        }
        return { content: [{ type: "text", text }] };
      }

      // CHANGING A PUBLIC SETTING IS THE OWNER'S SEALED ACT (116 R2/R3). The seal is installed only in
      // a process that holds the instance key (the gateway, at boot), so a stdio blog server — a bot's,
      // or the operator's own spawn — refuses before writing anything: a setting nothing can seal is a
      // setting the public pages render as the code defaults, so writing it would only lose the owner's.
      // R3/R4 adds the other half: only a POSITIVE owner — decided per CALL (`callIsOwner`: the
      // gateway's verified owner credential, or the mount's own actor when the call carried no
      // credential at all) — may seal. A peer, a door token, an unmarked caller and a self-written OAuth
      // row reach this mount but are not the owner, so they are refused here — a public setting they
      // wrote could never be one the public site renders.
      if (!blogSettingsSealInstalled() || !callIsOwner(extra)) {
        return { content: [{ type: "text", text: NO_SETTINGS_SEAL }], isError: true };
      }

      const updates = [];
      if (title !== undefined) updates.push(["blog_title", title]);
      if (tagline !== undefined) updates.push(["blog_tagline", tagline]);
      if (author !== undefined) updates.push(["blog_author", author]);

      // Handle deprecated `theme` param as alias
      if (theme !== undefined) {
        if (theme === "light") {
          updates.push(["blog_theme_mode", "light"]);
        } else if (theme === "dark") {
          updates.push(["blog_theme_mode", "dark"]);
        } else if (theme === "serif") {
          updates.push(["blog_theme_serif", "true"]);
        }
      }

      // New theme params
      if (theme_mode !== undefined) updates.push(["blog_theme_mode", theme_mode]);
      if (theme_serif !== undefined) updates.push(["blog_theme_serif", String(theme_serif)]);
      if (theme_blog_mode !== undefined) updates.push(["blog_theme_blog_mode", theme_blog_mode]);

      if (podcast_category !== undefined) updates.push(["blog_podcast_category", podcast_category]);
      if (podcast_type !== undefined) updates.push(["blog_podcast_type", podcast_type]);
      if (podcast_owner_email !== undefined) updates.push(["blog_podcast_owner_email", podcast_owner_email]);
      if (podcast_cover_url !== undefined) updates.push(["blog_podcast_cover_url", podcast_cover_url]);
      if (podcast_language !== undefined) updates.push(["blog_podcast_language", podcast_language]);
      if (songbook_on_index !== undefined) updates.push(["blog_songbook_on_index", String(songbook_on_index)]);

      for (const [key, value] of updates) {
        await db.execute({
          sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
          args: [key, value, value],
        });
      }

      // The public pages render ONLY these submitted keys' new values; every other key is carried
      // forward from the verified record (or its code default), never from the rows (116 R3).
      sealPublicSettingUpdates(Object.fromEntries(updates));

      return { content: [{ type: "text", text: `Updated ${updates.length} blog setting(s).` }] };
    }
  );

  // --- crow_blog_customize_theme ---
  server.tool(
    "crow_blog_customize_theme",
    "Apply custom CSS overrides to the blog theme",
    {
      css: z.string().max(10000).describe("Custom CSS to apply as overrides"),
    },
    async ({ css }, extra) => {
      // The value is printed inside a <style> element on the public blog, so a
      // value the blog would refuse to render is refused here too — nothing is
      // written, and the refusal says what it objected to without repeating the
      // value back.
      const cssRefusal = blogCssRefusal(css);
      if (cssRefusal) {
        return {
          content: [{ type: "text", text: `Custom CSS not saved (${cssRefusal}): the public blog would refuse to render it. Nothing was written.` }],
          isError: true,
        };
      }
      // Custom CSS is a PUBLIC setting too (it is printed into every public page), so it takes the same
      // owner's-seal refusal as the settings tool above (116 R3/R4): a process with no seal, or a caller
      // that is not a positive owner, changes nothing a visitor sees.
      if (!blogSettingsSealInstalled() || !callIsOwner(extra)) {
        return { content: [{ type: "text", text: NO_SETTINGS_SEAL }], isError: true };
      }
      await db.execute({
        sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES ('blog_custom_css', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = datetime('now')",
        args: [css, css],
      });
      sealPublicSettingUpdates({ blog_custom_css: css });
      return { content: [{ type: "text", text: `Custom CSS saved (${css.length} chars). Changes are live immediately.` }] };
    }
  );

  // --- crow_blog_stats ---
  server.tool(
    "crow_blog_stats",
    "Get blog statistics",
    {},
    async () => {
      const total = await db.execute("SELECT COUNT(*) as c FROM blog_posts");
      const published = await db.execute("SELECT COUNT(*) as c FROM blog_posts WHERE status = 'published'");
      const drafts = await db.execute("SELECT COUNT(*) as c FROM blog_posts WHERE status = 'draft'");

      const tags = await db.execute("SELECT tags FROM blog_posts WHERE tags IS NOT NULL AND tags != ''");
      const tagCounts = {};
      for (const row of tags.rows) {
        for (const tag of row.tags.split(",").map((t) => t.trim()).filter(Boolean)) {
          tagCounts[tag] = (tagCounts[tag] || 0) + 1;
        }
      }
      const topTags = Object.entries(tagCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([tag, count]) => `${tag} (${count})`)
        .join(", ");

      return {
        content: [{
          type: "text",
          text: `Blog Statistics:\n  Total posts: ${total.rows[0].c}\n  Published: ${published.rows[0].c}\n  Drafts: ${drafts.rows[0].c}\n  Top tags: ${topTags || "none"}`,
        }],
      };
    }
  );

  // --- Songbook Tools ---

  // --- crow_create_song ---
  server.tool(
    "crow_create_song",
    "Create a song in the songbook (stored as a blog post tagged 'songbook' with ChordPro content)",
    {
      title: z.string().max(500).describe("Song title"),
      content: z.string().max(50000).describe("ChordPro content (metadata block + chord chart)"),
      key: z.string().max(10).optional().describe("Musical key (e.g. Am, D, Bb)"),
      artist: z.string().max(200).optional().describe("Artist/composer name"),
      tags: z.string().max(500).optional().describe("Additional comma-separated tags (songbook is auto-added)"),
      audio_key: z.string().max(500).optional().describe("S3 key for audio file"),
      sunvox_key: z.string().max(500).optional().describe("S3 key for a SunVox project file (.sunvox/.xm/.mod) — renders an interactive practice player on the song page"),
      visibility: z.enum(["private", "public", "peers"]).optional().describe("Visibility (default: private)"),
    },
    async ({ title, content, key, artist, tags, audio_key, sunvox_key, visibility }) => {
      // Validate ChordPro content
      if (!isChordPro(content)) {
        return { content: [{ type: "text", text: "Content does not appear to be in ChordPro format. Include [Chord]lyric notation or ChordPro directives ({title:}, {key:}, {sov}/{eov}, etc.)." }], isError: true };
      }

      // Build tag string ensuring "songbook" is included
      const tagList = new Set((tags || "").split(",").map((t) => t.trim()).filter(Boolean));
      tagList.add("songbook");
      const finalTags = [...tagList].join(",");

      const baseSlug = generateSlug(title);
      const finalSlug = await uniqueSlug(baseSlug);
      const finalExcerpt = generateExcerpt(content);

      // Author fallback
      let finalAuthor = artist || null;
      if (!finalAuthor) {
        const authorSetting = await db.execute({
          sql: "SELECT value FROM dashboard_settings WHERE key = 'blog_author'",
          args: [],
        });
        if (authorSetting.rows.length > 0 && authorSetting.rows[0].value) {
          finalAuthor = authorSetting.rows[0].value;
        }
      }

      // Build metadata header if key/artist provided but not in content
      let finalContent = content;
      if (key && !content.match(/\*\*Key:\*\*/i)) {
        finalContent = `**Key:** ${key}\n` + finalContent;
      }
      if (artist && !content.match(/\*\*Artist:\*\*/i)) {
        finalContent = `**Artist:** ${artist}\n` + finalContent;
      }
      if (audio_key && !content.match(/\*\*Audio:\*\*/i)) {
        finalContent = `**Audio:** storage:${String(audio_key).replace(/[\r\n]+/g, "")}\n` + finalContent;
      }
      if (sunvox_key && !content.match(/\*\*SunVox:\*\*/i)) {
        finalContent = `**SunVox:** storage:${String(sunvox_key).replace(/[\r\n]+/g, "")}\n` + finalContent;
      }

      const result = await db.execute({
        sql: `INSERT INTO blog_posts (slug, title, content, excerpt, author, tags, cover_image_key, visibility)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [finalSlug, title, finalContent, finalExcerpt, finalAuthor, finalTags, null, visibility || "private"],
      });

      return {
        content: [{
          type: "text",
          text: `Created song: "${title}"\nID: ${result.lastInsertRowid}\nSlug: ${finalSlug}\nKey: ${key || "(not set)"}\nTags: ${finalTags}\n\nView at /blog/songbook/${finalSlug}\nUse crow_publish_post to make it live.`,
        }],
      };
    }
  );

  // --- crow_transpose_song ---
  server.tool(
    "crow_transpose_song",
    "Transpose a song to a different key (non-destructive — returns transposed content without modifying the post)",
    {
      id: z.number().describe("Post ID of the song"),
      target_key: z.string().max(10).describe("Target key (e.g. C, Am, Bb, F#m)"),
    },
    async ({ id, target_key }) => {
      const result = await db.execute({ sql: "SELECT * FROM blog_posts WHERE id = ?", args: [id] });
      if (result.rows.length === 0) {
        return { content: [{ type: "text", text: `Post ${id} not found.` }], isError: true };
      }
      const post = result.rows[0];
      if (!isChordPro(post.content)) {
        return { content: [{ type: "text", text: `Post ${id} is not a ChordPro song.` }], isError: true };
      }

      const ast = parseChordPro(post.content);
      const songMeta = parseSongMeta(post.content);
      if (!ast.meta.key && songMeta.key) {
        ast.meta.key = songMeta.key;
      }
      if (!ast.meta.key) {
        return { content: [{ type: "text", text: "No key found in song metadata. Add {key: X} directive or **Key:** X header." }], isError: true };
      }

      const transposed = transposeAst(ast, target_key);

      // Reconstruct ChordPro text from transposed AST (readable, saveable)
      const lines = [];
      if (transposed.meta.title) lines.push(`{title: ${transposed.meta.title}}`);
      if (transposed.meta.key) lines.push(`{key: ${transposed.meta.key}}`);
      if (transposed.meta.tempo) lines.push(`{tempo: ${transposed.meta.tempo}}`);
      if (transposed.meta.time) lines.push(`{time: ${transposed.meta.time}}`);
      if (transposed.meta.capo) lines.push(`{capo: ${transposed.meta.capo}}`);
      lines.push("");

      for (const section of transposed.sections) {
        if (section.type === "comment") {
          lines.push(`{comment: ${section.label}}`);
          continue;
        }
        const sectionType = section.type;
        if (section.label) {
          lines.push(`{start_of_${sectionType}: ${section.label}}`);
        } else {
          lines.push(`{start_of_${sectionType}}`);
        }
        for (const line of section.lines) {
          if (line.type === "empty") { lines.push(""); continue; }
          if (line.type === "comment") { lines.push(`{comment: ${line.text}}`); continue; }
          if (line.type !== "lyric") continue;
          let text = "";
          for (const seg of line.segments) {
            if (seg.chord) text += `[${seg.chord}]`;
            text += seg.lyric || "";
          }
          lines.push(text);
        }
        lines.push(`{end_of_${sectionType}}`);
        lines.push("");
      }

      const chordProText = lines.join("\n").trimEnd();

      return {
        content: [{
          type: "text",
          text: `"${post.title}" transposed from ${ast.meta.key} to ${target_key}:\n\n${chordProText}`,
        }],
      };
    }
  );

  // --- crow_list_songs ---
  server.tool(
    "crow_list_songs",
    "List songs in the songbook",
    {
      search: z.string().max(500).optional().describe("Full-text search"),
      key: z.string().max(10).optional().describe("Filter by musical key"),
      limit: z.number().min(1).max(100).optional().describe("Max results (default 20)"),
    },
    async ({ search, key, limit }) => {
      let sql, args;

      if (search) {
        const safeQuery = sanitizeFtsQuery(search);
        if (!safeQuery) {
          return { content: [{ type: "text", text: "Invalid search query." }], isError: true };
        }
        sql = `SELECT p.id, p.slug, p.title, p.status, p.visibility, p.tags, p.content, p.published_at, p.created_at
               FROM blog_posts p JOIN blog_posts_fts fts ON p.id = fts.rowid
               WHERE fts.blog_posts_fts MATCH ? AND p.tags LIKE '%songbook%'`;
        args = [safeQuery];
      } else {
        sql = `SELECT id, slug, title, status, visibility, tags, content, published_at, created_at
               FROM blog_posts WHERE tags LIKE '%songbook%'`;
        args = [];
      }

      sql += " ORDER BY created_at DESC LIMIT ?";
      args.push(limit || 20);

      const result = await db.execute({ sql, args });

      if (result.rows.length === 0) {
        return { content: [{ type: "text", text: "No songs found." }] };
      }

      const lines = result.rows.map((r) => {
        const meta = parseSongMeta(r.content);
        if (key && meta.key && meta.key.toLowerCase() !== key.toLowerCase()) return null;
        const statusIcon = r.status === "published" ? "[published]" : `[${r.status}]`;
        return `- #${r.id} ${statusIcon} ${r.title}${meta.artist ? ` — ${meta.artist}` : ""}\n  Key: ${meta.key || "?"} | /${r.slug} | ${r.published_at || r.created_at}`;
      }).filter(Boolean);

      if (lines.length === 0) {
        return { content: [{ type: "text", text: key ? `No songs found in key ${key}.` : "No songs found." }] };
      }

      return { content: [{ type: "text", text: `${lines.length} song(s):\n\n${lines.join("\n")}` }] };
    }
  );

  // --- crow_get_chord_diagram ---
  server.tool(
    "crow_get_chord_diagram",
    "Get an SVG chord diagram for a chord name",
    {
      chord: z.string().max(20).describe("Chord name (e.g. Am7, F#m7b5, Cmaj7)"),
      instrument: z.enum(["guitar", "piano"]).optional().describe("Instrument (default: guitar)"),
    },
    async ({ chord, instrument }) => {
      const result = getChordDiagram(chord, instrument || "guitar");
      if (!result || !result.svg) {
        return { content: [{ type: "text", text: `Could not generate diagram for "${chord}". Try a standard chord name.` }] };
      }
      return {
        content: [{
          type: "text",
          text: `${chord} (${instrument || "guitar"}):\n\n${result.svg}\n\nVoicing: ${JSON.stringify(result.voicing)}`,
        }],
      };
    }
  );

  // --- crow_create_setlist ---
  server.tool(
    "crow_create_setlist",
    "Create a setlist of songs",
    {
      name: z.string().max(200).describe("Setlist name"),
      description: z.string().max(1000).optional().describe("Description"),
      song_ids: z.array(z.number()).optional().describe("Song post IDs to add (in order)"),
      visibility: z.enum(["private", "public", "peers"]).optional().describe("Visibility (default: private)"),
    },
    async ({ name, description, song_ids, visibility }) => {
      const result = await db.execute({
        sql: "INSERT INTO songbook_setlists (name, description, visibility) VALUES (?, ?, ?)",
        args: [name, description || null, visibility || "private"],
      });
      const setlistId = result.lastInsertRowid;

      if (song_ids && song_ids.length > 0) {
        for (let i = 0; i < song_ids.length; i++) {
          await db.execute({
            sql: "INSERT OR IGNORE INTO songbook_setlist_items (setlist_id, post_id, position) VALUES (?, ?, ?)",
            args: [setlistId, song_ids[i], i],
          });
        }
      }

      return {
        content: [{
          type: "text",
          text: `Created setlist: "${name}" (ID: ${setlistId})${song_ids ? ` with ${song_ids.length} song(s)` : ""}`,
        }],
      };
    }
  );

  // --- crow_add_to_setlist ---
  server.tool(
    "crow_add_to_setlist",
    "Add a song to a setlist",
    {
      setlist_id: z.number().describe("Setlist ID"),
      post_id: z.number().describe("Song post ID"),
      position: z.number().optional().describe("Position in setlist (auto-appended if omitted)"),
      key_override: z.string().max(10).optional().describe("Override key for this song in this setlist"),
      notes: z.string().max(1000).optional().describe("Performance notes"),
    },
    async ({ setlist_id, post_id, position, key_override, notes }) => {
      // Verify setlist exists
      const setlist = await db.execute({ sql: "SELECT id FROM songbook_setlists WHERE id = ?", args: [setlist_id] });
      if (setlist.rows.length === 0) {
        return { content: [{ type: "text", text: `Setlist ${setlist_id} not found.` }], isError: true };
      }

      // Auto-append position
      if (position === undefined) {
        const maxPos = await db.execute({
          sql: "SELECT MAX(position) as max_pos FROM songbook_setlist_items WHERE setlist_id = ?",
          args: [setlist_id],
        });
        position = (maxPos.rows[0]?.max_pos ?? -1) + 1;
      }

      try {
        await db.execute({
          sql: "INSERT INTO songbook_setlist_items (setlist_id, post_id, position, key_override, notes) VALUES (?, ?, ?, ?, ?)",
          args: [setlist_id, post_id, position, key_override || null, notes || null],
        });
      } catch (err) {
        if (err.message?.includes("UNIQUE")) {
          return { content: [{ type: "text", text: `Song ${post_id} is already in setlist ${setlist_id}.` }], isError: true };
        }
        throw err;
      }

      return { content: [{ type: "text", text: `Added song ${post_id} to setlist ${setlist_id} at position ${position}.` }] };
    }
  );

  // --- crow_remove_from_setlist ---
  server.tool(
    "crow_remove_from_setlist",
    "Remove a song from a setlist",
    {
      setlist_id: z.number().describe("Setlist ID"),
      post_id: z.number().describe("Song post ID"),
    },
    async ({ setlist_id, post_id }) => {
      const result = await db.execute({
        sql: "DELETE FROM songbook_setlist_items WHERE setlist_id = ? AND post_id = ?",
        args: [setlist_id, post_id],
      });
      if (result.rowsAffected === 0) {
        return { content: [{ type: "text", text: `Song ${post_id} not found in setlist ${setlist_id}.` }], isError: true };
      }
      return { content: [{ type: "text", text: `Removed song ${post_id} from setlist ${setlist_id}.` }] };
    }
  );

  // --- crow_update_setlist ---
  server.tool(
    "crow_update_setlist",
    "Update setlist metadata or reorder songs",
    {
      id: z.number().describe("Setlist ID"),
      name: z.string().max(200).optional().describe("New name"),
      description: z.string().max(1000).optional().describe("New description"),
      visibility: z.enum(["private", "public", "peers"]).optional(),
      reorder: z.string().max(5000).optional().describe("JSON array of {post_id, position, key_override?} to reorder songs"),
    },
    async ({ id, name, description, visibility, reorder }) => {
      const setlist = await db.execute({ sql: "SELECT id FROM songbook_setlists WHERE id = ?", args: [id] });
      if (setlist.rows.length === 0) {
        return { content: [{ type: "text", text: `Setlist ${id} not found.` }], isError: true };
      }

      const updates = [];
      const args = [];
      if (name !== undefined) { updates.push("name = ?"); args.push(name); }
      if (description !== undefined) { updates.push("description = ?"); args.push(description); }
      if (visibility !== undefined) { updates.push("visibility = ?"); args.push(visibility); }

      if (updates.length > 0) {
        updates.push("updated_at = datetime('now')");
        args.push(id);
        await db.execute({ sql: `UPDATE songbook_setlists SET ${updates.join(", ")} WHERE id = ?`, args });
      }

      if (reorder) {
        let items;
        try { items = JSON.parse(reorder); } catch {
          return { content: [{ type: "text", text: "Invalid reorder JSON. Expected array of {post_id, position, key_override?}." }], isError: true };
        }
        for (const item of items) {
          const setClauses = ["position = ?"];
          const setArgs = [item.position];
          if (item.key_override !== undefined) {
            setClauses.push("key_override = ?");
            setArgs.push(item.key_override || null);
          }
          setArgs.push(id, item.post_id);
          await db.execute({
            sql: `UPDATE songbook_setlist_items SET ${setClauses.join(", ")} WHERE setlist_id = ? AND post_id = ?`,
            args: setArgs,
          });
        }
      }

      return { content: [{ type: "text", text: `Updated setlist ${id}.` }] };
    }
  );

  // --- crow_list_setlists ---
  server.tool(
    "crow_list_setlists",
    "List setlists",
    {
      limit: z.number().min(1).max(50).optional().describe("Max results (default 20)"),
    },
    async ({ limit }) => {
      const result = await db.execute({
        sql: `SELECT s.*, COUNT(si.id) as song_count
              FROM songbook_setlists s
              LEFT JOIN songbook_setlist_items si ON si.setlist_id = s.id
              GROUP BY s.id
              ORDER BY s.updated_at DESC
              LIMIT ?`,
        args: [limit || 20],
      });

      if (result.rows.length === 0) {
        return { content: [{ type: "text", text: "No setlists found." }] };
      }

      const lines = result.rows.map((r) =>
        `- #${r.id} "${r.name}" (${r.song_count} songs, ${r.visibility}) — ${r.updated_at}`
      );

      return { content: [{ type: "text", text: `${result.rows.length} setlist(s):\n\n${lines.join("\n")}` }] };
    }
  );

  // --- crow_get_setlist ---
  server.tool(
    "crow_get_setlist",
    "Get setlist details with songs",
    {
      id: z.number().describe("Setlist ID"),
    },
    async ({ id }) => {
      const setlist = await db.execute({ sql: "SELECT * FROM songbook_setlists WHERE id = ?", args: [id] });
      if (setlist.rows.length === 0) {
        return { content: [{ type: "text", text: `Setlist ${id} not found.` }], isError: true };
      }
      const s = setlist.rows[0];

      const items = await db.execute({
        sql: `SELECT si.*, bp.title, bp.slug, bp.content
              FROM songbook_setlist_items si
              JOIN blog_posts bp ON bp.id = si.post_id
              WHERE si.setlist_id = ?
              ORDER BY si.position`,
        args: [id],
      });

      const songLines = items.rows.map((item, i) => {
        const meta = parseSongMeta(item.content);
        const keyInfo = item.key_override
          ? `${item.key_override} (from ${meta.key || "?"})`
          : (meta.key || "?");
        return `  ${i + 1}. ${item.title} — Key: ${keyInfo}${item.notes ? ` [${item.notes}]` : ""}`;
      });

      return {
        content: [{
          type: "text",
          text: `# ${s.name}\n${s.description || ""}\nVisibility: ${s.visibility} | ${items.rows.length} song(s)\n\n${songLines.join("\n")}`,
        }],
      };
    }
  );

  // --- crow_delete_setlist ---
  server.tool(
    "crow_delete_setlist",
    "Permanently delete a setlist. Returns a preview and confirmation token on first call; pass the token back to execute.",
    {
      id: z.number().describe("Setlist ID"),
      confirm_token: z.string().max(100).describe('Confirmation token — pass "" on first call to get a preview, then pass the returned token to execute'),
    },
    async ({ id, confirm_token }) => {
      const setlist = await db.execute({ sql: "SELECT * FROM songbook_setlists WHERE id = ?", args: [id] });
      if (setlist.rows.length === 0) {
        return { content: [{ type: "text", text: `Setlist ${id} not found.` }], isError: true };
      }
      const s = setlist.rows[0];

      if (!shouldSkipGates()) {
        if (confirm_token) {
          if (!validateToken(confirm_token, "delete_setlist", id)) {
            return { content: [{ type: "text", text: 'Invalid or expired confirmation token. Pass confirm_token: "" to get a new preview.' }], isError: true };
          }
        } else {
          const token = generateToken("delete_setlist", id);
          const itemCount = await db.execute({
            sql: "SELECT COUNT(*) as c FROM songbook_setlist_items WHERE setlist_id = ?",
            args: [id],
          });
          return {
            content: [{
              type: "text",
              text: `⚠️ This will permanently delete:\n  Setlist #${s.id}: "${s.name}" (${itemCount.rows[0].c} songs)\n\nThis cannot be undone. Songs themselves are not deleted.\nTo proceed, call again with confirm_token: "${token}"`,
            }],
          };
        }
      }

      await db.execute({ sql: "DELETE FROM songbook_setlists WHERE id = ?", args: [id] });
      return { content: [{ type: "text", text: `Deleted setlist ${id}.` }] };
    }
  );

  // --- Prompts ---

  server.prompt(
    "blog-guide",
    "Blog publishing workflow — creating posts, themes, RSS feeds, and export",
    async () => {
      const text = `Crow Blog Publishing Guide

1. Creating Posts
   - Use crow_create_post with title and markdown content
   - Posts start as drafts — they won't appear publicly until published
   - Slugs are auto-generated from titles (or specify a custom slug)
   - Add tags, excerpt, and cover_image_url for richer metadata

2. Editing & Publishing
   - Edit drafts with crow_edit_post (update content, title, tags, etc.)
   - Publish with crow_publish_post — makes the post visible at /blog/:slug
   - Unpublish with crow_unpublish_post to revert to draft
   - Set visibility: "public" (anyone), "unlisted" (link only), or "private"

3. Themes & Customization
   - Use crow_blog_customize_theme to set colors, fonts, and layout
   - Configure blog name, tagline, and author via crow_blog_settings
   - Themes are applied globally to all published posts

4. Feeds & Sharing
   - RSS 2.0 feed at /blog/feed.xml, Atom feed at /blog/feed.atom
   - Share individual posts with crow_share_post to get shareable URLs
   - Export entire blog with crow_export_blog (markdown or HTML format)

5. Best Practices
   - Write in Markdown — it's rendered to clean HTML automatically
   - Use tags consistently for navigation and discovery
   - Set excerpts for better feed and listing appearances
   - Preview posts before publishing by checking them as drafts`;

      return { messages: [{ role: "user", content: { type: "text", text } }] };
    }
  );

  return server;
}
