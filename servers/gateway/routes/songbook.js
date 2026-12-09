/**
 * Songbook Public Routes
 *
 * GET /blog/songbook           — Songbook index (published songs)
 * GET /blog/songbook/lib/:file — SunVox player engine assets (whitelisted)
 * GET /blog/songbook/:slug     — Individual song page (?key=G&instrument=piano)
 * GET /blog/songbook/setlist/:id — Setlist view
 */

import { Router } from "express";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createDbClient, escapeLikePattern } from "../../db.js";
import { renderSongPage, renderSongbookIndex, renderSetlistPage } from "../../blog/songbook-renderer.js";
import { publicViewOf, publicViewColumns } from "../../blog/public-view.js";
import { publicBlogSettingsVerdict, readBlogPublishEraState, servePublicPost, servedPublicPosts } from "../../shared/blog-publish-seal.js";
import { BUNDLES_DIR, APP_BUNDLES } from "../bundles-config.js";

/**
 * SunVox player engine assets (MIT — see bundles/songbook/web/sunvox/LICENSE.txt),
 * pinned to libsunvox 2.1.4d. Exact-filename whitelist: anything else 404s,
 * so this route can never serve arbitrary bundle files.
 */
export const SUNVOX_LIB_FILES = {
  "sunvox.js": "application/javascript; charset=utf-8",
  "sunvox_lib_loader.js": "application/javascript; charset=utf-8",
  "sunvox.wasm": "application/wasm",
  // The upstream terms travel with the engine: song pages hand the binaries
  // to every visitor, so the licences are served beside them (linked from the
  // player card's "Powered by SunVox" line).
  "LICENSE.txt": "text/plain; charset=utf-8",
  "THIRD-PARTY-NOTICES.txt": "text/plain; charset=utf-8",
};

/** Resolve a whitelisted lib file, installed bundle first, repo fallback. */
export function resolveSunvoxLibFile(file) {
  if (!Object.hasOwn(SUNVOX_LIB_FILES, file)) return null;
  for (const base of [join(BUNDLES_DIR, "songbook"), join(APP_BUNDLES, "songbook")]) {
    const p = join(base, "web", "sunvox", file);
    if (existsSync(p)) return p;
  }
  return null;
}

/**
 * The blog settings a PUBLIC songbook page may render (116 R2/R3). The `blog:settings` seal decides: a
 * verified record answers the values it SEALED (never the rows), exactly as the blog pages do. A
 * pre-era install renders its rows, as it does today.
 */
async function getBlogSettings(db) {
  const result = await db.execute({
    sql: "SELECT key, value FROM dashboard_settings WHERE key LIKE 'blog_%'",
    args: [],
  });
  const rowMap = {};
  for (const r of result.rows) rowMap[r.key] = r.value;
  const verdict = publicBlogSettingsVerdict(rowMap);
  const s = {};
  if (verdict.use && verdict.values) {
    for (const [key, value] of Object.entries(verdict.values)) s[key.replace("blog_", "")] = value;
  }
  return {
    title: s.title || "Crow Blog",
    tagline: s.tagline || "",
    author: s.author || "",
    theme: s.theme || "dark",
    themeMode: s.theme_mode || "dark",
    themeSerif: s.theme_serif !== "false",
    themeBlogMode: s.theme_blog_mode || "",
  };
}

/**
 * May a PUBLIC setlist page be rendered at all (116 R4)?
 *
 * A setlist's own fields — its name, description, each item's `key_override` and its notes — live in
 * bot-writable crow.db and NOTHING seals them: no owner action binds them the way publishing binds a
 * post's public view. So on a CONVERTED install they are not something Crow can say the owner
 * published, and the page answers 404 — the same rule the post seal applies to an unsealed row.
 *
 * A pre-era install (no era record yet, or `pre-era`) renders exactly what it always rendered; an
 * unreadable record fails CLOSED, exactly as the post and settings readers do.
 * @returns {boolean}
 */
export function setlistsServable() {
  const era = readBlogPublishEraState();
  return era.state === "absent" || era.state === "pre-era";
}

/**
 * @returns {Router}
 */
export default function songbookRouter() {
  const router = Router();

  // GET /blog/songbook/lib/:file — SunVox engine assets (must be before :slug)
  router.get("/blog/songbook/lib/:file", (req, res) => {
    const p = resolveSunvoxLibFile(req.params.file);
    if (!p) return res.status(404).send("Not found");
    res.set("Content-Type", SUNVOX_LIB_FILES[req.params.file]);
    res.set("Cache-Control", "public, max-age=86400");
    res.set("X-Robots-Tag", "noindex");
    res.sendFile(p);
  });

  // GET /blog/songbook/setlist/:id — Setlist view (must be before :slug)
  router.get("/blog/songbook/setlist/:id", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const setlistId = parseInt(req.params.id, 10);
      if (isNaN(setlistId)) {
        return res.status(404).send("Setlist not found");
      }
      // A converted install serves no unsealed setlist (116 R4): read nothing, answer like a missing one.
      if (!setlistsServable()) {
        return res.status(404).send("Setlist not found");
      }

      const setlist = await db.execute({
        sql: "SELECT * FROM songbook_setlists WHERE id = ?",
        args: [setlistId],
      });

      if (setlist.rows.length === 0) {
        return res.status(404).send("Setlist not found");
      }

      // Only a setlist that says, exactly, that it is public is served. A
      // `songbook_setlists` row is bot-writable (crow.db is bound read-write
      // into every contained bot), so `private` is not the only value that must
      // be refused: an unknown or missing value fails closed too.
      const s = setlist.rows[0];
      if (s.visibility !== "public") {
        return res.status(404).send("Setlist not found");
      }

      // The same rule for the songs it lists: a setlist is public, so it may
      // show only posts that are published AND public. Without the visibility
      // clause a setlist naming a private or unlisted song would publish that
      // song's title, slug and key on the Funnel-public songbook.
      const items = await db.execute({
        sql: `SELECT si.post_id, si.position, si.key_override, si.notes, ${publicViewColumns("bp")}
              FROM songbook_setlist_items si
              JOIN blog_posts bp ON bp.id = si.post_id
              WHERE si.setlist_id = ? AND bp.status = 'published' AND bp.visibility = 'public'
              ORDER BY si.position`,
        args: [setlistId],
      });

      // A setlist can only list songs the owner published (116 R1): a refused song is left out, and the
      // numbering closes up over it.
      const songs = servedPublicPosts(items.rows);
      const html = renderSetlistPage(s, songs, { blogSettings: settings });
      res.type("html").send(html);
    } catch (err) {
      console.error("[songbook] Setlist page error:", err);
      res.status(500).send("Error loading setlist");
    } finally {
      db.close();
    }
  });

  // GET /blog/songbook — Index
  router.get("/blog/songbook", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const escaped = escapeLikePattern("songbook");

      const posts = await db.execute({
        sql: `SELECT ${publicViewColumns("bp")}
              FROM blog_posts bp
              WHERE bp.status = 'published' AND bp.visibility = 'public'
              AND bp.tags LIKE ? ESCAPE '\\'
              ORDER BY bp.published_at DESC
              LIMIT 100`,
        args: [`%${escaped}%`],
      });

      const songs = servedPublicPosts(posts.rows);
      if (songs.length === 0) {
        return res.status(404).send("Not found");
      }

      const html = renderSongbookIndex(songs, { blogSettings: settings });
      res.type("html").send(html);
    } catch (err) {
      console.error("[songbook] Index error:", err);
      res.status(500).send("Error loading songbook");
    } finally {
      db.close();
    }
  });

  // GET /blog/songbook/:slug — Individual song
  router.get("/blog/songbook/:slug", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const slug = req.params.slug;

      const result = await db.execute({
        sql: `SELECT ${publicViewColumns("bp")} FROM blog_posts bp WHERE bp.slug = ? AND bp.status = 'published' AND bp.visibility = 'public'`,
        args: [slug],
      });

      // A song is served only as the owner published it (116 R1): a song row edited after publishing —
      // its chords, its title, its `**Audio:**` line — is a 404, like a song that never existed.
      const row = result.rows[0];
      if (!row || !servePublicPost(row)) {
        return res.status(404).send("Song not found");
      }

      const post = publicViewOf(row);
      const targetKey = req.query.key || undefined;
      const instrument = req.query.instrument === "piano" ? "piano" : "guitar";

      const html = renderSongPage(post, {
        targetKey,
        instrument,
        blogSettings: settings,
      });

      res.type("html").send(html);
    } catch (err) {
      console.error("[songbook] Song page error:", err);
      res.status(500).send("Error loading song");
    } finally {
      db.close();
    }
  });

  return router;
}
