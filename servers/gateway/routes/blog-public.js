/**
 * Public Blog Routes
 *
 * GET /blog              — Index page (published public posts)
 * GET /blog/:slug        — Individual post
 * GET /blog/tag/:tag     — Posts filtered by tag
 * GET /blog/feed.xml     — RSS 2.0
 * GET /blog/feed.atom    — Atom
 * GET /blog/podcast.xml  — iTunes-compatible podcast RSS
 * GET /blog/registry.json — Registry metadata (gated by blog_listed setting)
 * GET /blog/discover.json — Lightweight discovery payload (always available)
 */

import { Router } from "express";
import { createDbClient, escapeLikePattern } from "../../db.js";
import { renderMarkdown, OWNER_MEDIA_BASE } from "../../blog/renderer.js";
import { isChordPro } from "../../blog/chordpro.js";
import { generateRss, generateAtom } from "../../blog/rss.js";
import { generatePodcastFeed } from "../../blog/podcast-rss.js";
import { LEGACY_FONT_IMPORT as FONT_IMPORT, legacyDesignTokensCss as designTokensCss } from "../dashboard/shared/design-tokens-legacy.js";
import { isAvailable, getObject, defaultBucket } from "../../storage/s3-client.js";
import { setMediaResponseHeaders } from "../../blog/media-policy.js";
import { loadCollectionsConfig } from "../blog/collections-config.js";
import { sanitizeLimitedHtml } from "../../blog/limited-html.js";
import { t, SUPPORTED_LANGS } from "../dashboard/shared/i18n.js";
import { safeBlogCss } from "./blog-css.js";
import { safePublicUrl, safePublicEmail } from "../../blog/public-setting-values.js";
import { publicViewOf, publicViewColumns, PUBLIC_VIEW_COLUMNS } from "../../blog/public-view.js";
import { publicBlogSettingsVerdict, verifyPublicPost, servePublicPost, servedPublicPosts } from "../../shared/blog-publish-seal.js";

/** The one WHERE every public listing starts from: the row claims to be public. */
const PUBLIC_ROW = "WHERE status = 'published' AND visibility = 'public'";

/**
 * The rows one ordered query returns that the OWNER published as they stand (116 R1).
 *
 * The seal is checked against the row, so a listing needs the whole public view of every candidate —
 * including its content, which is what the digest covers. Reading the table in CHUNK-sized pages keeps
 * one Funnel-public request from loading a whole blog at once: `skip` counts SERVED rows (so a page of
 * the public index is always `want` posts, whatever was refused in between), and the read stops as soon
 * as enough served rows are in hand. `project` shrinks what is KEPT (the sitemap and the counters only
 * need a field or two), so a long listing does not hold every body in memory.
 *
 * @param {object} db
 * @param {{where: string, args?: any[], order?: string, skip?: number, want?: number,
 *          project?: (row: object) => any, columns?: string}} query
 * @returns {Promise<any[]>}
 */
async function servedRows(db, {
  where, args = [], order = "", skip = 0, want = 500, project = null,
  columns = PUBLIC_VIEW_COLUMNS,
}) {
  const CHUNK = 64;
  const out = [];
  let rawOffset = 0;
  let servedSeen = 0;
  for (;;) {
    const { rows } = await db.execute({
      sql: `SELECT ${columns} FROM blog_posts ${where} ${order} LIMIT ${CHUNK} OFFSET ${rawOffset}`,
      args,
    });
    if (rows.length === 0) return out;
    rawOffset += rows.length;
    const served = new Set(servedPublicPosts(rows));
    for (const row of rows) {
      if (!served.has(row)) continue;
      servedSeen += 1;
      if (servedSeen <= skip) continue;
      out.push(project ? project(row) : row);
      if (out.length >= want) return out;
    }
    if (rows.length < CHUNK) return out;
  }
}

// Slugs under /blog/* that other routers (or earlier routes in this
// router) handle. Guards /blog/:slug from swallowing them if the mount
// order is ever perturbed by a refactor.
const RESERVED_BLOG_SLUGS = new Set([
  "api",
  "figures",
  "feed.xml",
  "feed.atom",
  "podcast.xml",
  "sitemap.xml",
  "research",
]);

/**
 * Derive site URL from request (respects X-Forwarded-Host when behind proxy).
 * Falls back to CROW_GATEWAY_URL env var, then localhost.
 */
function getSiteUrl(req) {
  const forwardedHost = req && typeof req.get === "function" ? req.get('X-Forwarded-Host') : undefined;
  if (forwardedHost) {
    const proto = req.get('X-Forwarded-Proto') || req.protocol;
    return `${proto}://${forwardedHost}`;
  }
  return process.env.CROW_GATEWAY_URL || `http://localhost:${process.env.PORT || process.env.CROW_GATEWAY_PORT || 3001}`;
}

/**
 * Every `blog_*` row, keyed by its full setting name. This is the exact map the `blog:settings` seal
 * covers (116 R2), so the writer and the reader hash the same rows.
 */
export async function readBlogSettingRows(db) {
  const result = await db.execute({
    sql: "SELECT key, value FROM dashboard_settings WHERE key LIKE 'blog_%'",
    args: [],
  });
  const rows = {};
  for (const r of result.rows) rows[r.key] = r.value;
  return rows;
}

/**
 * The `blog_*` values a PUBLIC page may render, or null when it must render the code defaults (116 R2/R3).
 *
 * A verified settings record answers the values it SEALED (never the rows), so a bot that rewrites
 * `blog_title` or the podcast fields changes nothing a visitor sees. With no record yet the install is
 * still pre-era and its rows answer as they always did; a forged record, a corrupt file or a converted
 * install with no record answers null, so the page renders the code defaults. Both public settings
 * readers (`getBlogSettings` here and the songbook's) go through this one decision.
 */
export async function sealedBlogSettingRows(db) {
  const rowMap = await readBlogSettingRows(db);
  const verdict = publicBlogSettingsVerdict(rowMap);
  return verdict.use ? verdict.values : null;
}

/**
 * Get blog settings from dashboard_settings table — as PUBLIC pages may render them (116 R2).
 */
export async function getBlogSettings(db) {
  const rowMap = await sealedBlogSettingRows(db);
  const s = {};
  if (rowMap) for (const [key, value] of Object.entries(rowMap)) s[key.replace("blog_", "")] = value;

  const songbookEscaped = escapeLikePattern("songbook");
  // The nav link appears only when a SERVED songbook post exists (116 R1): the seal decides what the
  // public site knows about, and that includes whether it has a songbook at all.
  const hasSongbookPosts = (await servedRows(db, {
    where: `${PUBLIC_ROW} AND tags LIKE ? ESCAPE '\\'`,
    args: [`%${songbookEscaped}%`],
    order: "ORDER BY published_at DESC",
    want: 1,
    project: () => true,
  })).length > 0;

  return {
    title: s.title || "Crow Blog",
    tagline: s.tagline || "",
    author: s.author || "",
    theme: s.theme || "dark",
    // Judged here as well as at the print site (designCss): a caller that
    // renders a page shell must never be handed a value that could close the
    // <style> element. A refused value renders as no custom CSS at all.
    customCss: safeBlogCss(s.custom_css || ""),
    podcastCategory: s.podcast_category || "Society & Culture",
    podcastType: s.podcast_type || "episodic",
    // Judged here as well as at the print site (podcast-rss.js), like
    // customCss above: the two podcast values that end up as a URL and an
    // address in the public feed are printed only when they really are one.
    // Anything else (`javascript:`, `data:`, a scheme-relative target, a
    // non-address) is omitted, never repaired.
    podcastOwnerEmail: safePublicEmail(s.podcast_owner_email),
    podcastCoverUrl: safePublicUrl(s.podcast_cover_url),
    podcastLanguage: s.podcast_language || "en",
    songbookOnIndex: s.songbook_on_index !== "false",
    hasSongbookPosts,
    themeMode: s.theme_mode || "dark",
    themeSerif: s.theme_serif !== "false",
    themeBlogMode: s.theme_blog_mode || "",
    themeDashboardMode: s.theme_dashboard_mode || "",
    collectionsNav: collectionsNav(),
  };
}

/** The nav entry for the optional collections page (off unless configured). */
function collectionsNav() {
  const cfg = loadCollectionsConfig();
  return cfg.enabled ? { enabled: true, navTitle: cfg.navTitle } : { enabled: false, navTitle: "" };
}

// data_case_studies belongs to the data-dashboard bundle, so a host without
// that bundle has no such table. Treat it as "no entries", log once.
let missingCaseStudiesLogged = false;
function isMissingCaseStudiesTable(err) {
  if (!/no such table:\s*data_case_studies/i.test(String(err?.message || ""))) return false;
  if (!missingCaseStudiesLogged) {
    missingCaseStudiesLogged = true;
    console.warn("[blog] data_case_studies table not present; case-study sections render empty");
  }
  return true;
}

const LIST_ITEM_STYLE = "margin:1rem 0;";
const LINK_STYLE = "font-weight:600;font-size:1.05em;text-decoration:none;";
const MUTED_STYLE = "color:var(--crow-text-secondary,#64748b);font-size:0.9em;margin-top:0.2rem";

function entryHtml(slug, title, excerpt, extra = "") {
  return `
        <li style="${LIST_ITEM_STYLE}">
          <a href="/blog/${escapeHtml(slug)}" style="${LINK_STYLE}">
            ${escapeHtml(title)}
          </a>
          ${excerpt ? `<div style="${MUTED_STYLE}">${escapeHtml(excerpt)}</div>` : ""}${extra}
        </li>`;
}

/** Prev/next links among one project's published case studies ("" when none or no table).
 *
 * A neighbour is another POST, so it has to serve on its own seal before its title or slug appears in
 * this post's navigation (116 R1). */
async function renderChapterNav(db, postId, chapterNav, lang) {
  const projectId = chapterNav.projectId;
  let prev;
  let next;
  try {
    const { rows: selfRow } = await db.execute({
      sql: "SELECT cs.display_order FROM data_case_studies cs WHERE cs.blog_post_id = ? AND cs.project_id = ?",
      args: [postId, projectId],
    });
    const order = selfRow[0]?.display_order;
    if (order == null) return "";
    const neighbour = async (cmp, dir) => {
      const { rows } = await db.execute({
        sql: `SELECT ${publicViewColumns("bp")}, cs.display_order
                FROM data_case_studies cs JOIN blog_posts bp ON bp.id = cs.blog_post_id
               WHERE cs.project_id = ? AND cs.display_order ${cmp} ?
                 AND bp.status = 'published' AND bp.visibility = 'public'
               ORDER BY cs.display_order ${dir} LIMIT 64`,
        args: [projectId, order],
      });
      return servedPublicPosts(rows)[0] || undefined;
    };
    prev = await neighbour("<", "DESC");
    next = await neighbour(">", "ASC");
  } catch (err) {
    if (isMissingCaseStudiesTable(err)) return "";
    throw err;
  }
  if (!prev && !next) return "";
  const indexLabel = chapterNav.indexLabel || t("blog.collections.allEntries", lang);
  const card = "flex:1 1 45%;text-decoration:none;padding:0.75rem 1rem;border-radius:6px;border:1px solid var(--crow-border,#e2e8f0);";
  const kicker = "font-size:0.75em;color:var(--crow-text-secondary,#64748b);text-transform:uppercase;letter-spacing:0.05em";
  return `
  <nav class="chapter-nav" style="margin-top:3rem;padding-top:1.5rem;border-top:1px solid var(--crow-border,#e2e8f0);display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap">
    ${prev ? `<a href="/blog/${escapeHtml(prev.slug)}" style="${card}">
      <div style="${kicker}">← ${escapeHtml(t("blog.collections.previous", lang))}</div>
      <div style="font-weight:600;margin-top:0.15rem">${escapeHtml(prev.title)}</div>
    </a>` : '<span style="flex:1 1 45%"></span>'}
    ${next ? `<a href="/blog/${escapeHtml(next.slug)}" style="${card}text-align:right;">
      <div style="${kicker}">${escapeHtml(t("blog.collections.next", lang))} →</div>
      <div style="font-weight:600;margin-top:0.15rem">${escapeHtml(next.title)}</div>
    </a>` : '<span style="flex:1 1 45%"></span>'}
  </nav>
  <div style="text-align:center;margin-top:1rem;">
    <a href="/blog/research" style="font-size:0.85em;color:var(--crow-text-secondary,#64748b);">${escapeHtml(indexLabel)}</a>
  </div>`;
}

/** A case-studies section: published, public posts linked from one project's case studies. */
async function renderCaseStudiesSection(db, section, lang) {
  let rows = [];
  try {
    ({ rows } = await db.execute({
      sql: `
        SELECT ${publicViewColumns("bp")}, cs.display_order
        FROM data_case_studies cs
        JOIN blog_posts bp ON bp.id = cs.blog_post_id
        WHERE cs.project_id = ?
          AND bp.status = 'published'
          AND bp.visibility = 'public'
        ORDER BY cs.display_order ASC, cs.id ASC
        LIMIT 200
      `,
      args: [section.projectId],
    }));
    rows = servedPublicPosts(rows);
  } catch (err) {
    if (!isMissingCaseStudiesTable(err)) throw err;
  }
  const empty = section.emptyText || t("blog.collections.empty", lang);
  const items = rows.map((r) => entryHtml(r.slug, r.title, r.excerpt)).join("");
  return `
  <h2 style="margin-top:2rem;">${escapeHtml(section.heading)}</h2>
  <ol style="list-style:none;padding-left:0;">
    ${items || `<li><em>${escapeHtml(empty)}</em></li>`}
  </ol>`;
}

/** The doc link for a post: the first rule whose slugContains is in the slug, else defaultFile. */
function docLinkHref(docLinks, slug) {
  const rule = docLinks.rules.find((r) => slug.includes(r.slugContains));
  return docLinks.base + encodeURIComponent(rule ? rule.file : docLinks.defaultFile);
}

/** A tag section: published, public posts carrying one tag. */
async function renderTagSection(db, section, lang) {
  const rows = await servedRows(db, {
    where: `${PUBLIC_ROW} AND tags LIKE ? ESCAPE '\\'`,
    args: [`%${escapeLikePattern(section.tag)}%`],
    order: "ORDER BY published_at DESC",
    want: 200,
  });
  if (rows.length === 0 && section.hideIfEmpty) return "";
  const items = rows.map((r) => {
    const extra = section.docLinks
      ? `
          <div style="margin-top:0.4rem;font-size:0.85em;color:var(--crow-text-secondary,#64748b);">
            <a href="${escapeHtml(docLinkHref(section.docLinks, r.slug))}">${escapeHtml(t("blog.collections.document", lang))}</a>
          </div>`
      : "";
    return entryHtml(r.slug, r.title, r.excerpt, extra);
  }).join("");
  return `
  <h2 style="margin-top:2.5rem;">${escapeHtml(section.heading)}</h2>
  ${section.blurb ? `<p style="color:var(--crow-text-secondary,#64748b);font-size:0.9em;margin-bottom:0.8rem;">${escapeHtml(section.blurb)}</p>` : ""}
  <ul style="list-style:none;padding-left:0;">
    ${items || `<li><em>${escapeHtml(t("blog.collections.empty", lang))}</em></li>`}
  </ul>`;
}

/**
 * Dark Editorial design system CSS.
 */
function designCss(settings) {
  return `
<style>
  ${FONT_IMPORT}

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  ${designTokensCss()}

  body {
    font-family: var(--crow-body-font, 'DM Sans', sans-serif);
    background: var(--crow-bg-deep);
    color: var(--crow-text-primary);
    line-height: 1.7;
    min-height: 100vh;
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.03'/%3E%3C/svg%3E");
  }

  a { color: var(--crow-accent); text-decoration: none; transition: color 0.2s; }
  a:hover { color: var(--crow-accent-hover); }

  .blog-header {
    max-width: 680px;
    margin: 0 auto;
    padding: 3rem 1.5rem 2rem;
    border-bottom: 1px solid var(--crow-border);
    margin-bottom: 2rem;
  }
  .blog-header h1 {
    font-family: 'Fraunces', serif;
    font-size: 2rem;
    font-weight: 700;
    letter-spacing: -0.02em;
  }
  .blog-header h1 a { color: var(--crow-text-primary); }
  .blog-header p {
    color: var(--crow-text-secondary);
    margin-top: 0.25rem;
    font-size: 0.95rem;
  }
  .blog-header nav {
    margin-top: 0.75rem;
    font-size: 0.85rem;
    color: var(--crow-text-muted);
  }
  .blog-header nav a { margin-right: 1rem; }

  .blog-content {
    max-width: 680px;
    margin: 0 auto;
    padding: 0 1.5rem 4rem;
  }

  /* Index — magazine card grid */
  .post-grid {
    display: grid;
    gap: 1.5rem;
  }
  .post-card {
    background: var(--crow-bg-surface);
    border: 1px solid var(--crow-border);
    border-radius: 12px;
    padding: 1.5rem;
    transition: transform 0.2s ease-out, box-shadow 0.2s;
    animation: fadeInUp 0.4s ease-out both;
  }
  .post-card:hover {
    transform: scale(1.01);
    box-shadow: 0 8px 24px rgba(0,0,0,0.3);
  }
  .post-card h2 {
    font-family: 'Fraunces', serif;
    font-size: 1.35rem;
    font-weight: 600;
    margin-bottom: 0.5rem;
    line-height: 1.3;
  }
  .post-card h2 a { color: var(--crow-text-primary); }
  .post-card h2 a:hover { color: var(--crow-accent); }
  .post-card .meta {
    font-size: 0.8rem;
    color: var(--crow-text-muted);
    font-family: 'JetBrains Mono', monospace;
    margin-bottom: 0.75rem;
  }
  .post-card .meta .date { color: var(--crow-accent); }
  .post-card .excerpt {
    color: var(--crow-text-secondary);
    font-size: 0.95rem;
    line-height: 1.6;
  }
  .post-card .tags { margin-top: 0.75rem; }
  .post-card .tags a {
    font-size: 0.75rem;
    color: var(--crow-accent);
    background: var(--crow-accent-muted);
    padding: 0.15rem 0.5rem;
    border-radius: 4px;
    margin-right: 0.35rem;
  }

  /* Single post */
  .post-single h1 {
    font-family: 'Fraunces', serif;
    font-size: 2.25rem;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.02em;
    margin-bottom: 0.75rem;
  }
  .post-single .meta {
    font-size: 0.85rem;
    color: var(--crow-text-muted);
    font-family: 'JetBrains Mono', monospace;
    margin-bottom: 2rem;
    padding-bottom: 1.5rem;
    border-bottom: 1px solid var(--crow-border);
  }
  .post-single .meta .date { color: var(--crow-accent); }
  .post-single .body { font-size: 1.05rem; }
  .post-single .body h1, .post-single .body h2, .post-single .body h3,
  .post-single .body h4, .post-single .body h5, .post-single .body h6 {
    font-family: 'Fraunces', serif;
    margin-top: 2rem;
    margin-bottom: 0.75rem;
  }
  .post-single .body h2 { font-size: 1.5rem; border-bottom: 1px solid var(--crow-border); padding-bottom: 0.35rem; }
  .post-single .body h3 { font-size: 1.25rem; }
  .post-single .body p { margin-bottom: 1.25rem; }
  .post-single .body ul, .post-single .body ol { margin-bottom: 1.25rem; padding-left: 1.5rem; }
  .post-single .body li { margin-bottom: 0.35rem; }
  .post-single .body blockquote {
    border-left: 3px solid var(--crow-accent);
    padding-left: 1rem;
    color: var(--crow-text-secondary);
    margin: 1.25rem 0;
    font-style: italic;
  }
  .post-single .body pre {
    background: var(--crow-bg-elevated);
    border: 1px solid var(--crow-border);
    border-radius: 8px;
    padding: 1rem;
    overflow-x: auto;
    margin: 1.25rem 0;
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.9rem;
  }
  .post-single .body code {
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.9em;
    background: var(--crow-bg-elevated);
    padding: 0.15rem 0.35rem;
    border-radius: 4px;
  }
  .post-single .body pre code { background: none; padding: 0; }
  .post-single .body img {
    max-width: 100%;
    height: auto;
    border-radius: 8px;
    margin: 1.25rem 0;
  }
  /* renderMarkdown() wraps every table in .table-scroll: a wide table
     scrolls inside the post column instead of widening the page. This page
     does not load the dashboard's componentsCss(), so the rule lives here. */
  .table-scroll { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  @media print { .table-scroll { overflow: visible; max-width: none; } }
  .post-single .body table {
    width: 100%;
    border-collapse: collapse;
    margin: 1.25rem 0;
  }
  .post-single .body th, .post-single .body td {
    border: 1px solid var(--crow-border);
    padding: 0.5rem 0.75rem;
    text-align: left;
  }
  .post-single .body th { background: var(--crow-bg-elevated); font-weight: 600; }

  .post-footer {
    margin-top: 3rem;
    padding-top: 1.5rem;
    border-top: 1px solid var(--crow-border);
    color: var(--crow-text-muted);
    font-size: 0.85rem;
  }

  .empty-state {
    text-align: center;
    padding: 4rem 1rem;
    color: var(--crow-text-muted);
  }
  .empty-state h2 { font-family: 'Fraunces', serif; font-size: 1.5rem; margin-bottom: 0.5rem; color: var(--crow-text-secondary); }

  .pagination {
    margin-top: 2rem;
    text-align: center;
    font-size: 0.9rem;
  }
  .pagination a {
    padding: 0.35rem 0.75rem;
    border: 1px solid var(--crow-border);
    border-radius: 6px;
    margin: 0 0.25rem;
  }

  @keyframes fadeInUp {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
  }

  ${safeBlogCss(settings.customCss)}
</style>`;
}

/**
 * HTML page shell.
 */
export function pageShell(settings, { title, content, ogMeta, lang }) {
  const htmlLang = SUPPORTED_LANGS.includes(lang) ? lang : "en";
  const effectiveMode = settings.themeBlogMode || settings.themeMode || "dark";
  const themeClass = [
    effectiveMode === "light" ? "theme-light" : "",
    settings.themeSerif ? "theme-serif" : "",
  ].filter(Boolean).join(" ");
  const og = ogMeta || "";
  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} — ${escapeHtml(settings.title)}</title>
  ${og}
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(settings.title)} RSS" href="/blog/feed.xml">
  <link rel="alternate" type="application/atom+xml" title="${escapeHtml(settings.title)} Atom" href="/blog/feed.atom">
  ${designCss(settings)}
</head>
<body class="${themeClass}">
  <header class="blog-header">
    <h1><a href="/blog">${escapeHtml(settings.title)}</a></h1>
    ${settings.tagline ? `<p>${escapeHtml(settings.tagline)}</p>` : ""}
    <nav>
      <a href="/blog">Posts</a>
      ${settings.collectionsNav?.enabled ? `<a href="/blog/research">${escapeHtml(settings.collectionsNav.navTitle)}</a>` : ""}
      ${settings.hasSongbookPosts ? `<a href="/blog/songbook">Songbook</a>` : ""}
      <a href="/blog/feed.xml">RSS</a>
    </nav>
  </header>
  <main class="blog-content">
    ${content}
  </main>
</body>
</html>`;
}

function escapeHtml(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatDate(dateStr) {
  if (!dateStr) return "";
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  } catch {
    return dateStr;
  }
}

/**
 * A character that could CONTINUE a storage key. A link match followed by one of
 * these is a STRICT PREFIX of a longer key's link, not a link to this key — so
 * `a/b.pn` is not served just because a post links `a/b.png`.
 *
 * `-` is in the class because keys carry it; `/` and `.` continue a path or a
 * filename; `%` continues a percent-encoded character; `~` and `_` continue a
 * filename a key can be made of. The end of the content is a clean boundary.
 */
const KEY_CONTINUES = /[A-Za-z0-9._%/~-]/;

/**
 * Every spelling of a key a rendered link can carry: the raw key
 * (`/blog/media/a/b.png`, `storage:a/b.png`), encoded per segment (what the
 * renderer writes for a key with a space), and encoded whole (what the songbook
 * writes for a SunVox project, `%2F` and all). A lone surrogate has no
 * percent-encoded spelling; the raw form stands.
 * @param {string} key
 * @returns {string[]}
 */
function keySpellings(key) {
  const spellings = new Set([key]);
  try {
    spellings.add(key.split("/").map(encodeURIComponent).join("/"));
    spellings.add(encodeURIComponent(key));
  } catch {
    // Not encodable: the raw spelling above is all there is.
  }
  return [...spellings].filter(Boolean);
}

/**
 * The strings a post's body must contain for it to be a candidate of `key` — a
 * media link (`/blog/media/<spelling>`) or the renderer's `storage:<spelling>`
 * form, in every spelling keySpellings gives.
 * @param {string} key
 * @returns {string[]}
 */
function linkNeedles(key) {
  const needles = new Set();
  for (const spelling of keySpellings(key)) {
    needles.add(`/blog/media/${spelling}`);
    needles.add(`storage:${spelling}`);
  }
  return [...needles];
}

/**
 * True when `content` links one of `needles` and the match is not merely the head
 * of a longer key (see KEY_CONTINUES).
 * @param {string} content
 * @param {string[]} needles
 * @returns {boolean}
 */
function contentLinksAny(content, needles) {
  const text = String(content || "");
  for (const needle of needles) {
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const after = text.charAt(at + needle.length);
      if (after === "" || !KEY_CONTINUES.test(after)) return true;
    }
  }
  return false;
}

/**
 * True when a SERVED public post USES `key` — as its cover, or linked from its body (116 R2).
 *
 * The rows are the same candidates the route used before; the difference is that each one must also
 * SERVE: the seal (116 R1) decides that, so a key named by a row a bot flipped to published, or by
 * one edited after the owner published it, is not a grant. A pre-era row still serves, so every key
 * an unsealed published post uses keeps working exactly as it did.
 * @param {object} db
 * @param {string} key
 * @returns {Promise<object|null>} the row that grants the key, or null (the caller needs it to know
 *   whether the post serves SEALED — R3's bucket rule applies only then)
 */
async function servedPostUsesKey(db, key) {
  const needles = linkNeedles(key);
  const linkClause = needles.map(() => "instr(content, ?) > 0").join(" OR ");
  const { rows } = await db.execute({
    sql: `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts
           WHERE status = 'published' AND visibility = 'public'
             AND (cover_image_key = ?${linkClause ? ` OR ${linkClause}` : ""})`,
    args: [key, ...needles],
  });
  if (rows.length === 0) return null;
  const served = new Set(servedPublicPosts(rows));
  return rows.find((row) => served.has(row) && (row.cover_image_key === key || contentLinksAny(row.content, needles))) || null;
}

/**
 * The buckets a SEALED post's media key may be read from (116 R3): this instance's own files bucket
 * (however the storage server names it — `<prefix>-files`, or the legacy `crow-files` when no prefix
 * is configured) plus the legacy `crow-files` name. A `storage_files` row pointing anywhere else is a
 * key in a bucket this public route does not publish from, so it is refused.
 * @returns {Set<string>}
 */
function allowedMediaBuckets() {
  const out = new Set(["crow-files"]);
  try {
    const own = defaultBucket();
    if (typeof own === "string" && own) out.add(own);
  } catch { /* no storage configured: only the legacy bucket is granted */ }
  return out;
}

/**
 * The PUBLIC post page for one SERVED row, exactly as `GET /blog/:slug` prints it (116 R4).
 *
 * One renderer for one page: the public route below and the owner's confirm page
 * (`/dashboard/blog/confirm-public`, which previews a HELD post's candidate view) both call this, so what
 * the owner reviews is what a visitor would see. It reads only the row it is given (plus chapter
 * navigation from the collections config) and returns the whole HTML document.
 *
 * @param {object} db
 * @param {object} row a `PUBLIC_VIEW_COLUMNS` row
 * @param {{settings: object, siteUrl?: string}} o
 * @returns {Promise<string>} the page
 */
export async function renderPublicPostPage(db, row, { settings, siteUrl: rawSiteUrl = null }) {
  // Everything printed below comes from the VIEW, never from the row directly, so a field added to a
  // template later cannot be one the seal does not cover.
  const post = publicViewOf(row);

  const html = renderMarkdown(post.content);
  // Phase 8.5: inject blog-hydrate.js on posts that contain
  // case-study figures, so static <img> fallbacks become live
  // Chart.js/Leaflet widgets. Inspected on the rendered content to
  // avoid loading the hydrate script + vendored Chart.js/Leaflet on
  // non-case-study posts. Served from the tea-maps bundle's shared
  // mount so everything (vendored deps + shared renderer) resolves
  // off a single origin.
  const hasFigures = /<figure\s+class="crow-(chart|map)"/i.test(html);
  const hydrateScript = hasFigures
    ? `\n<script defer data-hydrate-entry="1" data-bundle-version="3" src="/blog/assets/shared/blog-hydrate.js?v=3"></script>`
    : "";
  const tags = (post.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
  const tagsHtml = tags.length > 0
    ? `<div class="tags" style="margin-top:0.5rem">${tags.map((t) => `<a href="/blog/tag/${encodeURIComponent(t)}">${escapeHtml(t)}</a>`).join(" ")}</div>`
    : "";

  // Chapter navigation: only when the collections config names a
  // chapterNav and this post carries its tag. Neighbours come from
  // data_case_studies.display_order within the configured project.
  const navCfg = loadCollectionsConfig();
  const chapterNavHtml = navCfg.enabled && navCfg.chapterNav && tags.includes(navCfg.chapterNav.tag)
    ? await renderChapterNav(db, post.id, navCfg.chapterNav, navCfg.lang)
    : "";

  const coverHtml = post.cover_image_key
    ? `<figure style="margin:-0.5rem 0 2rem"><img src="/blog/media/${encodeURIComponent(post.cover_image_key)}" alt="${escapeHtml(post.title)}" style="width:100%;border-radius:12px;max-height:400px;object-fit:cover"></figure>`
    : "";

  // The origin is derived from the request's forwarded host, so it is
  // client-shaped text: escaped like every other value in an attribute.
  const siteUrl = escapeHtml(rawSiteUrl == null ? getSiteUrl(null) : rawSiteUrl);
  const ogImage = post.cover_image_key
    ? `\n  <meta property="og:image" content="${siteUrl}/blog/media/${encodeURIComponent(post.cover_image_key)}">`
    : "";
  const ogMeta = `
  <meta property="og:title" content="${escapeHtml(post.title)}">
  <meta property="og:description" content="${escapeHtml(post.excerpt || "")}">
  <meta property="og:type" content="article">
  <meta property="og:url" content="${siteUrl}/blog/${escapeHtml(post.slug)}">
  <meta name="author" content="${escapeHtml(post.author || settings.author || "")}">${ogImage}`;

  const content = `<article class="post-single">
  <h1>${escapeHtml(post.title)}</h1>
  ${coverHtml}
  <div class="meta">
    <span class="date">${formatDate(post.published_at)}</span>${post.author ? ` · ${escapeHtml(post.author)}` : ""}
    ${tagsHtml}
  </div>
  <div class="body">${html}</div>
  ${chapterNavHtml}
  <div class="post-footer">
    <a href="/blog">← Back to all posts</a>
  </div>
</article>${hydrateScript}`;

  return pageShell(settings, { title: post.title, content, ogMeta });
}

/**
 * @param {object} [deps]
 * @param {{ isAvailable?: Function, getObject?: Function }} [deps.storage]
 *   Test seam for the object store: the suite has no ESM module mocks, and a
 *   test that asserts which media keys a public request may reach must not
 *   need a live S3/MinIO. Production passes nothing and the storage client is
 *   used as-is.
 * @returns {Router}
 */
export default function blogPublicRouter({ storage = {} } = {}) {
  const router = Router();
  const storageIsAvailable = storage.isAvailable || isAvailable;
  const storageGetObject = storage.getObject || getObject;

  // POST /blog/preview — Render markdown to HTML (auth-required via dashboard auth)
  router.post("/blog/preview", async (req, res) => {
    // Only allow authenticated requests (dashboard session)
    if (!req.headers.cookie?.includes("crow_session")) {
      return res.status(401).json({ error: "Authentication required" });
    }
    const { markdown } = req.body;
    if (!markdown) {
      return res.status(400).json({ error: "Missing markdown field" });
    }
    try {
      // OWNER PREVIEW: the editor is drawing a DRAFT, so its media references go
      // to the dashboard's own media route (the public /blog/media route serves
      // a key only once a published public post uses it). Public pages and bot
      // rendering never pass a media base.
      const html = renderMarkdown(markdown, { mediaBase: OWNER_MEDIA_BASE });
      res.json({ html });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /blog — Index
  router.get("/blog", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      // A page number is a SERVED-page number now, so it is bounded: a request for page 10 000 would
      // otherwise walk the table looking for posts to refuse.
      const page = Math.min(Math.max(1, parseInt(req.query.page || "1", 10) || 1), 1000);
      const perPage = 10;
      const offset = (page - 1) * perPage;

      const songbookFilter = settings.songbookOnIndex ? "" : " AND (tags IS NULL OR tags NOT LIKE '%songbook%')";
      // Only posts the OWNER published as they stand (116 R1): a row a bot flipped to published, or one
      // edited after publishing, is not on the public index at all — its title never appears here.
      const display = await servedRows(db, {
        where: `${PUBLIC_ROW}${songbookFilter}`,
        order: "ORDER BY published_at DESC",
        skip: offset,
        want: perPage + 1,
      });

      const hasMore = display.length > perPage;
      const pagePosts = display.slice(0, perPage);

      let content;
      if (pagePosts.length === 0) {
        content = `<div class="empty-state"><h2>No posts yet</h2><p>Check back soon.</p></div>`;
      } else {
        const cards = pagePosts.map((row, i) => {
          const p = publicViewOf(row);
          const tags = (p.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
          const tagsHtml = tags.length > 0
            ? `<div class="tags">${tags.map((t) => `<a href="/blog/tag/${encodeURIComponent(t)}">${escapeHtml(t)}</a>`).join("")}</div>`
            : "";
          const coverHtml = p.cover_image_key
            ? `<img src="/blog/media/${encodeURIComponent(p.cover_image_key)}" alt="" loading="lazy" style="width:100%;height:200px;object-fit:cover;border-radius:8px 8px 0 0;margin:-1.5rem -1.5rem 1rem;width:calc(100% + 3rem)">`
            : "";
          return `<article class="post-card" style="animation-delay: ${i * 50}ms">
  ${coverHtml}
  <h2><a href="/blog/${escapeHtml(p.slug)}">${escapeHtml(p.title)}</a></h2>
  <div class="meta"><span class="date">${formatDate(p.published_at)}</span>${p.author ? ` · ${escapeHtml(p.author)}` : ""}</div>
  <p class="excerpt">${escapeHtml(p.excerpt || "")}</p>
  ${tagsHtml}
</article>`;
        }).join("\n");

        let pagination = "";
        if (page > 1 || hasMore) {
          pagination = `<div class="pagination">`;
          if (page > 1) pagination += `<a href="/blog?page=${page - 1}">← Newer</a>`;
          if (hasMore) pagination += `<a href="/blog?page=${page + 1}">Older →</a>`;
          pagination += `</div>`;
        }

        content = `<div class="post-grid">${cards}</div>${pagination}`;
      }

      res.type("html").send(pageShell(settings, { title: "Posts", content }));
    } catch (err) {
      console.error("[blog] Index error:", err);
      res.status(500).send("Error loading blog");
    } finally {
      db.close();
    }
  });

  // GET /blog/feed.xml — RSS 2.0
  router.get("/blog/feed.xml", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const posts = await servedRows(db, { where: PUBLIC_ROW, order: "ORDER BY published_at DESC", want: 50 });
      const siteUrl = getSiteUrl(req);
      const xml = generateRss({ title: settings.title, description: settings.tagline, siteUrl, author: settings.author, posts: posts.map(publicViewOf) });
      res.type("application/rss+xml").send(xml);
    } finally {
      db.close();
    }
  });

  // GET /blog/feed.atom — Atom
  router.get("/blog/feed.atom", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const posts = await servedRows(db, { where: PUBLIC_ROW, order: "ORDER BY published_at DESC", want: 50 });
      const siteUrl = getSiteUrl(req);
      const xml = generateAtom({ title: settings.title, description: settings.tagline, siteUrl, author: settings.author, posts: posts.map(publicViewOf) });
      res.type("application/atom+xml").send(xml);
    } finally {
      db.close();
    }
  });

  // GET /blog/podcast.xml — iTunes-compatible podcast RSS feed
  router.get("/blog/podcast.xml", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const posts = await servedRows(db, {
        where: `${PUBLIC_ROW} AND tags LIKE '%podcast%'`,
        order: "ORDER BY published_at DESC",
        want: 200,
      });

      if (posts.length === 0) {
        res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${escapeHtml(settings.title)}</title><description>No episodes yet.</description></channel></rss>`);
        return;
      }

      const siteUrl = getSiteUrl(req);
      const xml = await generatePodcastFeed(posts.map(publicViewOf), {
        title: settings.title,
        tagline: settings.tagline,
        author: settings.author,
        siteUrl,
        coverImageUrl: settings.podcastCoverUrl,
        ownerEmail: settings.podcastOwnerEmail,
        category: settings.podcastCategory,
        showType: settings.podcastType,
        language: settings.podcastLanguage,
      });
      res.type("application/xml").send(xml);
    } catch (err) {
      console.error("[blog] Podcast feed error:", err);
      res.status(500).send("Error generating podcast feed");
    } finally {
      db.close();
    }
  });

  // GET /blog/sitemap.xml — XML Sitemap
  router.get("/blog/sitemap.xml", async (req, res) => {
    const db = createDbClient();
    try {
      // Only served posts, and only what the sitemap prints is kept in memory (116 R1).
      const posts = await servedRows(db, {
        where: PUBLIC_ROW,
        order: "ORDER BY published_at DESC",
        want: 2000,
        project: (row) => ({ slug: row.slug, updated_at: row.updated_at, published_at: row.published_at }),
      });
      const siteUrl = getSiteUrl(req);

      let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
      xml += `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
      xml += `  <url>\n    <loc>${escapeHtml(siteUrl)}/blog</loc>\n  </url>\n`;
      for (const post of posts) {
        const lastmod = post.updated_at || post.published_at;
        xml += `  <url>\n`;
        xml += `    <loc>${escapeHtml(siteUrl)}/blog/${escapeHtml(post.slug)}</loc>\n`;
        if (lastmod) {
          xml += `    <lastmod>${new Date(lastmod).toISOString().split("T")[0]}</lastmod>\n`;
        }
        xml += `  </url>\n`;
      }
      xml += `</urlset>\n`;

      res.set("Cache-Control", "public, max-age=3600");
      res.type("application/xml").send(xml);
    } catch (err) {
      console.error("[blog] Sitemap error:", err);
      res.status(500).send("Error generating sitemap");
    } finally {
      db.close();
    }
  });

  // GET /blog/registry.json — Registry payload (gated by blog_listed setting)
  router.get("/blog/registry.json", async (req, res) => {
    const db = createDbClient();
    try {
      // Check if blog owner has opted into registry listing. `blog_listed` is a PUBLIC setting, so
      // it comes from the same sealed map as the rest (116 R2): a bot flipping it on lists nothing.
      const settingsRows = await sealedBlogSettingRows(db).catch(() => null);
      const listed = settingsRows?.blog_listed === "true";
      if (!listed) {
        res.status(404).json({ error: "not_listed" });
        return;
      }

      const settings = await getBlogSettings(db);
      const siteUrl = getSiteUrl(req);

      // The counts are the number of posts the public site really serves (116 R1): a refused post is not
      // hinted at by a count either.
      const served = await servedRows(db, {
        where: PUBLIC_ROW,
        order: "ORDER BY published_at DESC",
        want: 5000,
        project: (row) => ({ published_at: row.published_at }),
      });
      const postCount = served.length;
      const lastPublished = served.length > 0 ? served[0].published_at : null;

      res.set("Cache-Control", "public, max-age=3600");
      res.json({
        title: settings.title,
        tagline: settings.tagline || null,
        author: settings.author || null,
        url: `${siteUrl}/blog`,
        post_count: postCount,
        last_published: lastPublished,
      });
    } catch (err) {
      console.error("[blog] Registry endpoint error:", err);
      res.status(500).json({ error: "internal" });
    } finally {
      db.close();
    }
  });

  // GET /blog/discover.json — Lightweight discovery payload (always available)
  router.get("/blog/discover.json", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const siteUrl = getSiteUrl(req);

      const postCount = (await servedRows(db, {
        where: PUBLIC_ROW,
        order: "ORDER BY published_at DESC",
        want: 5000,
        project: () => true,
      })).length;

      res.set("Cache-Control", "public, max-age=3600");
      res.json({
        crow_blog: true,
        title: settings.title,
        rss_url: `${siteUrl}/blog/feed.xml`,
        atom_url: `${siteUrl}/blog/feed.atom`,
        post_count: postCount,
      });
    } catch (err) {
      console.error("[blog] Discover endpoint error:", err);
      res.status(500).json({ error: "internal" });
    } finally {
      db.close();
    }
  });

  // GET /blog/tag/:tag — Posts by tag
  router.get("/blog/tag/:tag", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const tag = req.params.tag;
      const escaped = escapeLikePattern(tag);

      const posts = await servedRows(db, {
        where: `${PUBLIC_ROW} AND tags LIKE ? ESCAPE '\\'`,
        args: [`%${escaped}%`],
        order: "ORDER BY published_at DESC",
        want: 50,
      });

      let content;
      if (posts.length === 0) {
        content = `<div class="empty-state"><h2>No posts tagged "${escapeHtml(tag)}"</h2><p><a href="/blog">← All posts</a></p></div>`;
      } else {
        const cards = posts.map((row, i) => {
          const p = publicViewOf(row);
          const tags = (p.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
          const tagsHtml = tags.length > 0
            ? `<div class="tags">${tags.map((t) => `<a href="/blog/tag/${encodeURIComponent(t)}">${escapeHtml(t)}</a>`).join("")}</div>`
            : "";
          return `<article class="post-card" style="animation-delay: ${i * 50}ms">
  <h2><a href="/blog/${escapeHtml(p.slug)}">${escapeHtml(p.title)}</a></h2>
  <div class="meta"><span class="date">${formatDate(p.published_at)}</span>${p.author ? ` · ${escapeHtml(p.author)}` : ""}</div>
  <p class="excerpt">${escapeHtml(p.excerpt || "")}</p>
  ${tagsHtml}
</article>`;
        }).join("\n");

        content = `<h2 style="font-family:'Fraunces',serif;margin-bottom:1.5rem">Tagged: ${escapeHtml(tag)}</h2>
<div class="post-grid">${cards}</div>
<div class="pagination"><a href="/blog">← All posts</a></div>`;
      }

      res.type("html").send(pageShell(settings, { title: `Tag: ${tag}`, content }));
    } catch (err) {
      console.error("[blog] Tag page error:", err);
      res.status(500).send("Error loading blog");
    } finally {
      db.close();
    }
  });

  // GET /blog/media/:key — Public media files linked to blog posts
  router.get("/blog/media/:key(*)", async (req, res) => {
    const db = createDbClient();
    try {
      const s3Key = req.params.key;

      // Security: serve a key only when it belongs to a PUBLISHED PUBLIC blog
      // post in one of exactly two ways:
      //   (b) it is such a post's cover_image_key, or
      //   (c) one of their bodies links it, i.e. the rendered
      //       `/blog/media/<key>`, the `storage:<key>` form the renderer and
      //       the songbook turn into it, or its percent-encoded spelling (per
      //       segment, and the whole-key form the songbook emits for a SunVox
      //       project).
      // There is no third rule. A storage_files row's `reference_id` naming a
      // published public post is NOT a grant: the uploader supplies it, so a
      // bot could point any object at any published post and have
      // `/blog/media` serve it on this Funnel-public route. A file becomes
      // public when a post actually USES it — as its cover, or linked in its
      // text — and not before.
      //
      // 116 R2: the post must also SERVE, i.e. be one the OWNER published as it
      // stands (the publish seal's decision). So a key named by a row a bot
      // flipped to published, or by a published row edited afterwards, is not a
      // grant either, and the key must be one the SERVED post's sealed view
      // names. A pre-era row still serves, so an install's existing media keeps
      // working exactly as before.
      //
      // The BUCKET is then the storage row's own, and only as far as a key the
      // sealed view names is concerned: the row is read for its type and bucket
      // (a key is only meaningful inside the bucket it was stored in), and it
      // never grants anything by itself. 116 R3: a SEALED post's key is published
      // only from this instance's files bucket (or the legacy `crow-files`) — a
      // row pointing anywhere else is refused — while a pre-era post keeps its
      // own bucket as before.
      //
      // And a storage row of another KIND is never served here, however it is
      // linked: (b) and (c) are about a blog post's USE of a key, not about the
      // object being harmless, so `research_source`/`research_note` (and any
      // other type) stays off the public Funnel even when a public post's body
      // happens to spell its key. Only 'blog_post' and an UNTYPED row
      // (NULL/'', the older inline uploads) qualify.
      if (!s3Key) return res.status(404).send("Not found");
      const rows = await db.execute({
        sql: `SELECT sf.mime_type, sf.bucket
                FROM storage_files sf
               WHERE sf.s3_key = ?
                 AND (sf.reference_type = 'blog_post'
                      OR sf.reference_type IS NULL
                      OR sf.reference_type = '')`,
        args: [s3Key],
      });

      if (rows.rows.length === 0) {
        return res.status(404).send("Not found");
      }
      const servingPost = await servedPostUsesKey(db, s3Key);
      if (!servingPost) {
        return res.status(404).send("Not found");
      }

      // 116 R3: a SEALED post publishes only from THIS INSTANCE's files bucket (or the legacy
      // `crow-files`), so a `storage_files` row an uploader pointed at another bucket grants nothing
      // for a sealed key (`s3_key` is UNIQUE, so the row's own bucket is the only choice there is). A
      // pre-era post keeps the row's own bucket, exactly as before.
      const sealedPost = verifyPublicPost(servingPost).reason === "sealed";
      if (sealedPost) {
        const named = rows.rows[0].bucket ? String(rows.rows[0].bucket) : "";
        if (named && !allowedMediaBuckets().has(named)) return res.status(404).send("Not found");
      }
      const file = rows.rows[0];

      if (!(await storageIsAvailable())) {
        return res.status(503).send("Storage unavailable");
      }

      // The row's OWN bucket (an upload may name one): a key is only meaningful
      // inside the bucket it was stored in. Empty means the client's default.
      const bucket = file.bucket ? String(file.bucket) : "";
      const { stream, stat } = bucket
        ? await storageGetObject(s3Key, { bucket })
        : await storageGetObject(s3Key);

      res.set("Content-Length", String(stat.size));
      // This is a Funnel-public route: a stored object must never be an inline
      // DOCUMENT on the dashboard's origin. media-policy.js is the one rule
      // both media routes use — an inline-capable type is a raster image,
      // audio, video or a `.sunvox` octet-stream; HTML, SVG, PDF and everything
      // else goes out as an attachment under a sandboxing CSP, nosniff always.
      // The type is the row's `mime_type` (the object store's own content-type
      // only when the row has none), and media-policy parses it: both are
      // uploader-influenced text, and only a clean single `type/subtype` — never
      // the raw string, never a comma-shaped list — reaches `Content-Type`.
      setMediaResponseHeaders(res, {
        mimeType: file.mime_type,
        objectContentType: stat.metaData?.["content-type"],
        s3Key,
        cacheControl: "public, max-age=86400",
      });
      stream.pipe(res);
    } catch (err) {
      console.error("[blog] Media error:", err);
      res.status(404).send("Not found");
    } finally {
      db.close();
    }
  });

  // GET /blog/research — the optional collections page. Everything on it comes
  // from the owner-edited collections config (servers/gateway/blog/
  // collections-config.js); with no config the page does not exist.
  router.get("/blog/research", async (req, res) => {
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const cfg = loadCollectionsConfig();
      if (!cfg.enabled) {
        res.status(404).type("html").send(pageShell(settings, {
          title: "Not Found",
          content: `<div class="empty-state"><h2>Page not found</h2><p><a href="/blog">← Back to blog</a></p></div>`,
        }));
        return;
      }
      const lang = cfg.lang;
      const sectionsHtml = [];
      for (const section of cfg.sections) {
        if (section.kind === "case-studies") {
          sectionsHtml.push(await renderCaseStudiesSection(db, section, lang));
        } else if (section.kind === "tag") {
          sectionsHtml.push(await renderTagSection(db, section, lang));
        }
      }

      const featuredHtml = cfg.featured ? `
  <section style="margin-top:2rem;padding:1.5rem;border-radius:8px;background:var(--crow-bg-elevated,#f8fafc);border:1px solid var(--crow-border,#e2e8f0);">
    <h2 style="margin-top:0;font-size:1.25em;">${escapeHtml(cfg.featured.title)}</h2>
    <p style="margin-bottom:0;">${sanitizeLimitedHtml(cfg.featured.blurbHtml)}</p>
  </section>` : "";

      const content = `
<article class="post-single" style="max-width:48rem;margin:0 auto;">
  <h1>${escapeHtml(cfg.pageTitle)}</h1>
  ${cfg.intro ? `<p style="color:var(--crow-text-secondary,#64748b);font-size:0.95em;">${escapeHtml(cfg.intro)}</p>` : ""}
  ${featuredHtml}
  ${sectionsHtml.join("\n")}
</article>`;

      res.type("html").send(pageShell(settings, { title: cfg.pageTitle, content, lang }));
    } catch (err) {
      console.error("[blog] /research error:", err);
      res.status(500).send("Error loading page");
    } finally {
      db.close();
    }
  });

  // GET /blog/:slug — Single post (must be last to avoid matching feed/tag routes)
  router.get("/blog/:slug", async (req, res, next) => {
    // Belt-and-suspenders guard: /blog/api/* and /blog/figures/* are
    // handled by blogEmbedApiRouter which mounts BEFORE this router.
    // The guard protects against a future refactor that reorders app.use.
    if (RESERVED_BLOG_SLUGS.has(req.params.slug)) return next();
    const db = createDbClient();
    try {
      const settings = await getBlogSettings(db);
      const slug = req.params.slug;

      const result = await db.execute({
        sql: `SELECT ${PUBLIC_VIEW_COLUMNS} FROM blog_posts WHERE slug = ? AND status = 'published' AND visibility = 'public'`,
        args: [slug],
      });

      // SERVED ONLY AS PUBLISHED (116 R1): the row must be the one the owner sealed — same title, same
      // body, same slug, same cover. An edited or never-sealed row is a plain 404, exactly like a post
      // that does not exist, so a refused post says nothing about itself.
      const row = result.rows[0];
      if (!row || !servePublicPost(row)) {
        res.status(404).type("html").send(pageShell(settings, {
          title: "Not Found",
          content: `<div class="empty-state"><h2>Post not found</h2><p><a href="/blog">← Back to blog</a></p></div>`,
        }));
        return;
      }

      // Everything printed below comes from the VIEW, never from the row directly, so a field added to a
      // template later cannot be one the seal does not cover.
      const post = publicViewOf(row);

      // Songbook posts redirect to their canonical songbook URL
      if (post.tags?.includes("songbook") && isChordPro(post.content)) {
        const qs = req.url.includes("?") ? "?" + req.url.split("?")[1] : "";
        return res.redirect(301, `/blog/songbook/${post.slug}${qs}`);
      }

      // One renderer for this page (the owner's confirm page previews a held post through it too).
      res.type("html").send(await renderPublicPostPage(db, row, { settings, siteUrl: getSiteUrl(req) }));
    } catch (err) {
      console.error("[blog] Post error:", err);
      res.status(500).send("Error loading post");
    } finally {
      db.close();
    }
  });

  return router;
}
