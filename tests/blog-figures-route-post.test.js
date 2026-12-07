/**
 * GET /blog/figures/:filename serves the PNGs a public post embeds. There are
 * exactly TWO rules that may grant an object, and either one passing serves it:
 *
 *   (1) the filename's digits name a case-study SECTION, whose case study is
 *       attached to a published+public blog post (the original rule,
 *       loadPublishedSection — unchanged);
 *   (2) the filename is a POST's own figure — `p<postId>-<hash>.png` — its digits name a `blog_posts.id`
 *       whose row is status='published' AND visibility='public' AND whose `content` contains
 *       the exact string `/blog/figures/<filename>`.
 *
 * The two rules read two NAME SPACES, one each: a bare `<digits>-…` name is judged by the SECTION rule
 * only, and a `p<digits>-…` name only by the POST rule. Only the post rule could grant a post's figure
 * before, when the digits were read as "either id" — so a PRIVATE section S's `S-<h>.png` was served
 * whenever post S happened to be published, public, and naming that file in its body.
 *
 * Rule (2) exists because the data-dashboard's blog republish names a figure after the POST
 * (`p<postId>-<hash>.png`), not after a section: without it every republished figure 404s on the public
 * post and the post goes live with broken images. A post can therefore only expose figures its own
 * published body names — naming another figure (or another post's figure) grants nothing.
 *
 * Neither rule passing is the same 404 as before, and neither the filename
 * regex, the headers/caching nor the bucket changes.
 *
 * The database is a real crow.db (scripts/init-db.js) in a scratch home; the
 * object store is stubbed through the router's `storage.getObject` seam (the
 * same seam routes/blog-public.js takes), so nothing opens a socket to S3 and
 * the assertions are about the DECISION and the bytes that go out.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import express from "express";
import { createDbClient } from "../servers/db.js";

const ROOT = new URL("..", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "blog-figures-post-"));
const dataDir = join(tmp, "data");
mkdirSync(dataDir);
process.env.CROW_HOME = join(tmp, "home");
process.env.CROW_DATA_DIR = dataDir;
delete process.env.CROW_DB_PATH;
// Never let the figures bucket setting leak in from the outer environment.
delete process.env.CROW_BLOG_FIGURES_BUCKET;
delete process.env.BLOG_FIGURE_GATEWAY_URL;

const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");
/** s3 key -> { bytes, mime } — the whole "object store". */
const objects = new Map();
/** s3 keys (and buckets) the route asked the store for. */
const asked = [];

let server;
let base;
/** figure NAME (no `figures/` prefix) -> the post/section id it is named after. */
const named = {};

/** The blog's own figure name for a SECTION: `<digits>-<16 hex>.png`. */
function figureName(id, hash = "0123456789abcdef") {
  return `${id}-${hash}.png`;
}

/** The name a POST's own figure has: `p<postId>-<16 hex>.png` (the post name space). */
function postFigureName(id, hash = "0123456789abcdef") {
  return `p${id}-${hash}.png`;
}

/** The body the blog renderer writes for one figure. */
function bodyNaming(name) {
  return `<p>Charts.</p>\n<figure class="crow-chart"><img src="/blog/figures/${name}" alt="a chart" width="1200" height="800"></figure>`;
}

/** Put an object in the fake store under `figures/<name>`. */
function putFigure(name) {
  const bytes = Buffer.concat([PNG_MAGIC, Buffer.from(`figure bytes for ${name}`)]);
  objects.set(`figures/${name}`, { bytes, mime: "image/png" });
  return bytes;
}

async function addPost(db, { slug, status, visibility, content }) {
  const info = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, status, visibility)
          VALUES (?, ?, ?, ?, ?)`,
    args: [slug, slug, content, status, visibility],
  });
  return Number(info.lastInsertRowid);
}

async function fetchFigure(name) {
  const r = await fetch(`${base}/blog/figures/${name}`);
  return {
    status: r.status,
    contentType: r.headers.get("content-type"),
    cacheControl: r.headers.get("cache-control"),
    body: Buffer.from(await r.arrayBuffer()),
  };
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dataDir, CROW_HOME: process.env.CROW_HOME },
    stdio: "pipe",
    cwd: ROOT,
  });
  const db = createDbClient(join(dataDir, "crow.db"));
  // The data-dashboard's own tables (bundles/data-dashboard/server/init-tables.js),
  // minimal here: only the columns the section rule reads.
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS data_case_studies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      blog_post_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS data_case_study_sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_study_id INTEGER NOT NULL,
      section_type TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      title TEXT,
      content TEXT,
      sql TEXT,
      config TEXT,
      caption TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // (1) a published+public post whose own body names its figure (a POST figure: the `p` name space).
  const publicPost = await addPost(db, {
    slug: "public-chapter", status: "published", visibility: "public", content: "placeholder",
  });
  const publicFigure = postFigureName(publicPost);
  const publicBytes = putFigure(publicFigure);
  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [bodyNaming(publicFigure), publicPost],
  });
  named.public = { name: publicFigure, bytes: publicBytes };

  // (2) the same shaped post, still a draft, naming its figure.
  const draftPost = await addPost(db, {
    slug: "draft-chapter", status: "draft", visibility: "public", content: "placeholder",
  });
  const draftFigure = postFigureName(draftPost);
  putFigure(draftFigure);
  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [bodyNaming(draftFigure), draftPost],
  });
  named.draft = { name: draftFigure };

  // (3) published, but only visible to peers/private.
  const privatePost = await addPost(db, {
    slug: "private-chapter", status: "published", visibility: "private", content: "placeholder",
  });
  const privateFigure = postFigureName(privatePost);
  putFigure(privateFigure);
  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [bodyNaming(privateFigure), privatePost],
  });
  named.private = { name: privateFigure };

  // (4) published+public, but its body names ANOTHER figure than the one asked for.
  const otherPost = await addPost(db, {
    slug: "other-chapter", status: "published", visibility: "public", content: "placeholder",
  });
  const otherNamed = postFigureName(otherPost, "aaaaaaaaaaaaaaaa");
  putFigure(otherNamed);
  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [bodyNaming(otherNamed), otherPost],
  });
  const otherAsked = postFigureName(otherPost, "bbbbbbbbbbbbbbbb");
  putFigure(otherAsked);
  named.other = { named: otherNamed, asked: otherAsked };

  // (5) the ORIGINAL rule: a case-study section attached to the public post.
  // The public post's body does not name this figure — only the section does.
  const study = await db.execute({
    sql: "INSERT INTO data_case_studies (title, blog_post_id) VALUES ('Chapter study', ?)",
    args: [publicPost],
  });
  const section = await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title)
          VALUES (?, 'chart', 'A chart')`,
    args: [Number(study.lastInsertRowid)],
  });
  const sectionFigure = figureName(Number(section.lastInsertRowid));
  const sectionBytes = putFigure(sectionFigure);
  named.section = { name: sectionFigure, bytes: sectionBytes };

  // A section attached to the DRAFT post: the section rule refuses it too.
  const draftStudy = await db.execute({
    sql: "INSERT INTO data_case_studies (title, blog_post_id) VALUES ('Draft study', ?)",
    args: [draftPost],
  });
  const draftSection = await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title)
          VALUES (?, 'chart', 'A draft chart')`,
    args: [Number(draftStudy.lastInsertRowid)],
  });
  const draftSectionFigure = figureName(Number(draftSection.lastInsertRowid));
  putFigure(draftSectionFigure);
  named.draftSection = { name: draftSectionFigure };

  db.close();

  const { blogEmbedApiRouter } = await import("../servers/gateway/routes/blog-embed-api.js");
  const app = express();
  app.use(blogEmbedApiRouter({
    storage: {
      async getObject(key, opts = {}) {
        asked.push({ key, bucket: opts.bucket || null });
        const o = objects.get(key);
        if (!o) throw new Error("Object not found");
        return {
          stream: Readable.from([o.bytes]),
          stat: { size: o.bytes.length, metaData: { "content-type": o.mime } },
        };
      },
    },
  }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("(1) a published+public post that names the figure in its own body serves it", async () => {
  const { name, bytes } = named.public;
  const r = await fetchFigure(name);
  assert.equal(r.status, 200, `the post names /blog/figures/${name}`);
  assert.equal(r.contentType, "image/png");
  assert.deepEqual(r.body, bytes, "the object's own bytes go out");
  assert.equal(r.cacheControl, "public, max-age=31536000, immutable", "caching is unchanged");
  assert.deepEqual(
    asked.at(-1),
    { key: `figures/${name}`, bucket: "blog-figures" },
    "the same key and bucket as before",
  );
});

test("(2) the same shape as a DRAFT post is refused", async () => {
  const r = await fetchFigure(named.draft.name);
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.body.toString()), { error: "not_found" });
});

test("(3) a published but non-public (private) post is refused", async () => {
  const r = await fetchFigure(named.private.name);
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.body.toString()), { error: "not_found" });
});

test("(4) a published+public post that names a DIFFERENT figure does not expose this one", async () => {
  const other = await fetchFigure(named.other.named);
  assert.equal(other.status, 200, "the figure its body names is served");

  const r = await fetchFigure(named.other.asked);
  assert.equal(r.status, 404, "a figure its body does not name is not");
  assert.deepEqual(JSON.parse(r.body.toString()), { error: "not_found" });
});

test("(5) the original SECTION rule still serves its figure", async () => {
  const r = await fetchFigure(named.section.name);
  assert.equal(r.status, 200, "the section is attached to a published+public post");
  assert.deepEqual(r.body, named.section.bytes);
  assert.equal(r.contentType, "image/png");
});

test("(5b) the section rule still refuses a section on a draft post", async () => {
  const r = await fetchFigure(named.draftSection.name);
  assert.equal(r.status, 404);
});

test("(6) a name matching neither rule is the same 404, and a bad name is still a 400", async () => {
  const r = await fetchFigure(figureName(424242));
  assert.equal(r.status, 404);
  assert.deepEqual(JSON.parse(r.body.toString()), { error: "not_found" });

  const bad = await fetchFigure("not-a-figure.png");
  assert.equal(bad.status, 400);
  assert.deepEqual(JSON.parse(bad.body.toString()), { error: "bad_filename" });
});

/* ------------------------------------------------------------------------------------------------
 * F1: POST FIGURES GET THEIR OWN NAME SPACE.
 *
 * The digits of `<digits>-<hash>.png` used to be read as EITHER a case-study section id OR a blog post
 * id, so a PRIVATE section S's figure was served whenever post S happened to be published+public and
 * named the file — a confused-id grant on a public route. Two shapes now, one rule each:
 *   - `<digits>-<8..64 hex>.png`  is judged ONLY by the section rule;
 *   - `p<digits>-<8..64 hex>.png` is judged ONLY by the post rule (the republish writes this name).
 * Everything else is the same 400 as before.
 * ---------------------------------------------------------------------------------------------- */

/** The shared crow.db, opened for one setup step (the route opens its own per request). */
async function withDb(fn) {
  const db = createDbClient(join(dataDir, "crow.db"));
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

/**
 * The confused-id world, built ONCE for the three name-space tests: section id 11 is a PRIVATE section
 * (its case study has no post) while blog post 11 is published+public and names both `11-<hash>.png`
 * and `p11-<hash>.png`; section id 12 IS published (its study is attached to published+public post 14)
 * and no post names `p12-…`.
 */
let confused = null;
async function confusedIdWorld() {
  if (confused) return confused;
  const sectionName = figureName(11);
  const postName = postFigureName(11);
  const publishedSectionName = figureName(12, "fedcba9876543210");
  putFigure(sectionName);
  putFigure(postName);
  putFigure(publishedSectionName);
  putFigure(postFigureName(12, "fedcba9876543210"));
  await withDb(async (db) => {
    // Post 11 is published+public and its body names BOTH names: the bare one (a section's shape) and
    // the p-prefixed one (a post's shape).
    await db.execute({
      sql: `INSERT INTO blog_posts (id, slug, title, content, status, visibility)
            VALUES (11, 'confused-id', 'Confused id', ?, 'published', 'public')`,
      args: [bodyNaming(sectionName) + "\n" + bodyNaming(postName)],
    });
    // A study with NO post, carrying section 11: the section rule refuses it.
    const privateStudy = await db.execute({
      sql: "INSERT INTO data_case_studies (title, blog_post_id) VALUES ('Private study', NULL)",
      args: [],
    });
    await db.execute({
      sql: `INSERT INTO data_case_study_sections (id, case_study_id, section_type, title)
            VALUES (11, ?, 'chart', 'A private chart')`,
      args: [Number(privateStudy.lastInsertRowid)],
    });
    // A published+public post 14 with a plain body, and a PUBLISHED section 12 on its study.
    await db.execute({
      sql: `INSERT INTO blog_posts (id, slug, title, content, status, visibility)
            VALUES (14, 'published-section', 'Published section', 'No figure is named here.', 'published', 'public')`,
      args: [],
    });
    const publicStudy = await db.execute({
      sql: "INSERT INTO data_case_studies (title, blog_post_id) VALUES ('Published study', 14)",
      args: [],
    });
    await db.execute({
      sql: `INSERT INTO data_case_study_sections (id, case_study_id, section_type, title)
            VALUES (12, ?, 'chart', 'A published chart')`,
      args: [Number(publicStudy.lastInsertRowid)],
    });
  });
  confused = { sectionName, postName, publishedSectionName };
  return confused;
}

test("(7) a section's figure is judged ONLY by the section rule, even when post <S> is published and names it", async () => {
  const { sectionName } = await confusedIdWorld();
  const r = await fetchFigure(sectionName);
  assert.equal(
    r.status,
    404,
    `section 11's study is not published, so the confused-id grant is gone for ${sectionName}`,
  );
  assert.deepEqual(JSON.parse(r.body.toString()), { error: "not_found" });
});

test("(7b) a post's own `p<postId>-<hash>.png` is served for that published+public post", async () => {
  const { postName } = await confusedIdWorld();
  const r = await fetchFigure(postName);
  assert.equal(r.status, 200, `post 11's body names /blog/figures/${postName}`);
  assert.equal(r.contentType, "image/png");
  assert.deepEqual(
    asked.at(-1),
    { key: `figures/${postName}`, bucket: "blog-figures" },
    "the p-name is the object key, unchanged otherwise",
  );
});

test("(7c) a `p<id>-<hash>.png` is NEVER granted by the section rule", async () => {
  const { publishedSectionName } = await confusedIdWorld();
  const { status } = await fetchFigure(publishedSectionName);
  assert.equal(status, 200, "section 12 IS published: its own bare name is served");

  const refused = await fetchFigure(postFigureName(12, "fedcba9876543210"));
  assert.equal(refused.status, 404, "no post names p12-…, so the p-shape grants nothing here");
  assert.deepEqual(JSON.parse(refused.body.toString()), { error: "not_found" });
});

test("(7d) the sanitizer keeps the new p-shape and still refuses every other /blog/figures/ name", async () => {
  const { renderMarkdown } = await import("../servers/blog/renderer.js");

  const kept = renderMarkdown("![a chart](/blog/figures/p12-0123456789abcdef.png)");
  assert.match(
    kept,
    /src="\/blog\/figures\/p12-0123456789abcdef\.png"/,
    `the new post shape survives the sanitizer: ${kept}`,
  );

  const section = renderMarkdown("![a chart](/blog/figures/12-0123456789abcdef.png)");
  assert.match(
    section,
    /src="\/blog\/figures\/12-0123456789abcdef\.png"/,
    `the existing section shape is unchanged: ${section}`,
  );

  for (const bad of [
    "x12-0123456789abcdef.png",
    "p-0123456789abcdef.png",
    "p12-0123456789abcdef.png?x=1",
  ]) {
    const html = renderMarkdown(`![a chart](/blog/figures/${bad})`);
    assert.equal(
      html.includes("/blog/figures/"),
      false,
      `${bad} is not one of the two shapes, so the image is dropped (${html})`,
    );
  }
});