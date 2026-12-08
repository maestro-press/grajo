/**
 * The public knowledge base escapes every bot-writable value it prints.
 *
 * `/kb/*` is reachable on the same origin as the owner's dashboard, and the
 * tables it reads (`kb_collections`, `kb_categories`, `kb_category_names`,
 * `kb_articles`) live in bot-writable crow.db. Two of those values were printed
 * raw before this test existed:
 *
 *   - `kb_collections.languages` decides the page's `<html lang>` attribute, the
 *     `hreflang` of every language toggle and the language tag chips — it is now
 *     parsed into a language-tag allowlist (`languageCodes`);
 *   - a collection/category slug is pasted into breadcrumb `href`s — those are
 *     now escaped like any other attribute, and `languageToggle` escapes the
 *     URL, the tag and the label it is given.
 *
 * The tables are created with the bundle's OWN `initKbTables`, so the schema is
 * never a copy. Scratch CROW_HOME/data dir and a real crow.db from
 * scripts/init-db.js.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";

const dir = mkdtempSync(join(tmpdir(), "kb-public-escaping-"));
const DATA = join(dir, "data");
const HOME = join(dir, "home");
const CROW_HOME = join(dir, "crow");
mkdirSync(DATA, { recursive: true });
mkdirSync(HOME, { recursive: true });
mkdirSync(CROW_HOME, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = CROW_HOME;
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
process.env.CROW_TASKS_DB_PATH = join(DATA, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.CROW_DISABLE_NOSTR = "1";
process.env.CROW_DISABLE_HEALTH_MONITOR = "1";

const REPO = join(import.meta.dirname, "..");
const DB_FILE = join(DATA, "crow.db");

/** A slug and a languages value a contained bot can write straight into crow.db. */
const HOSTILE_SLUG = `herons"><script>alert('slug')</script>`;
const HOSTILE_LANGUAGES = `en,es"><script>alert('lang')</script>`;

let db = null;
let server = null;
let base = null;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  const { initKbTables } = await import("../bundles/knowledge-base/server/init-tables.js");
  await initKbTables(db);

  // Two public collections, so /kb renders its index instead of redirecting.
  const insertCollection = async (slug, name, languages) => {
    const { rows } = await db.execute({
      sql: `INSERT INTO kb_collections (slug, name, description, default_language, languages, visibility)
            VALUES (?, ?, ?, 'en', ?, 'public') RETURNING id`,
      args: [slug, name, `About ${name}`, languages],
    });
    return Number(rows[0].id);
  };
  const hostileId = await insertCollection(HOSTILE_SLUG, "Herons", HOSTILE_LANGUAGES);
  await insertCollection("herons", "A second collection", "en");

  const { rows: catRows } = await db.execute({
    sql: "INSERT INTO kb_categories (collection_id, slug, sort_order) VALUES (?, ?, 0) RETURNING id",
    args: [hostileId, `cat"><script>alert('cat')</script>`],
  });
  const categoryId = Number(catRows[0].id);
  await db.execute({
    sql: "INSERT INTO kb_category_names (category_id, language, name) VALUES (?, 'en', ?)",
    args: [categoryId, `Cat"><script>alert('catname')</script>`],
  });
  await db.execute({
    sql: `INSERT INTO kb_articles (collection_id, category_id, pair_id, language, slug, title, content, excerpt, status, published_at)
          VALUES (?, ?, 'pair-1', ?, ?, ?, ?, ?, 'published', datetime('now'))`,
    args: [
      hostileId,
      categoryId,
      `en"><script>alert('alang')</script>`,
      "an-article",
      "An article",
      "Body text.",
      `Excerpt <script>alert('excerpt')</script>`,
    ],
  });

  const { default: kbPublicRouter } = await import("../bundles/knowledge-base/routes/kb-public.js");
  const app = express();
  app.use(kbPublicRouter());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  try { server?.close(); } catch { /* gone */ }
  try { db?.close?.(); } catch { /* gone */ }
  rmSync(dir, { recursive: true, force: true });
});

async function get(path) {
  const r = await fetch(base + path);
  return { status: r.status, text: await r.text() };
}

test("languageToggle escapes the tag, the URL and the label it is given", async () => {
  const { languageToggle } = await import("../bundles/knowledge-base/routes/a11y.js");
  const html = languageToggle("en", `"><script>alert('tag')</script>`, `/kb/"><script>alert('url')</script>`);
  assert.equal(html.includes("<script>"), false, "no raw script tag in the toggle");
  assert.match(html, /&lt;script&gt;/, "the tag is escaped text");
});

test("GET /kb: a hostile `languages` value is not printed as markup", async () => {
  const r = await get("/kb");
  assert.equal(r.status, 200);
  assert.equal(/<script/i.test(r.text), false, "no script tag anywhere on the index");
  assert.match(r.text, /<span class="tag">EN<\/span>/, "the one valid tag still renders");
});

test("GET /kb/:collection: the page lang comes from the allowlist, never the column", async () => {
  const r = await get(`/kb/${encodeURIComponent(HOSTILE_SLUG)}`);
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<script>alert('lang')"), false, "the languages column is not markup");
  assert.equal(r.text.includes("<script>alert('alang')"), false, "an article's language is not markup");
  assert.equal(r.text.includes("<script>alert('excerpt')"), false, "an excerpt is escaped");
  assert.match(r.text, /<html lang="en">/, "an unparseable languages value falls back to en");
});

test("GET /kb/:collection: a hostile slug and category name are escaped in the breadcrumbs and pills", async () => {
  const r = await get(`/kb/${encodeURIComponent(HOSTILE_SLUG)}`);
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<script>alert('slug')"), false, "the slug is escaped in every href");
  assert.equal(r.text.includes("<script>alert('cat')"), false);
  assert.equal(r.text.includes("<script>alert('catname')"), false);
  assert.equal(/<script/i.test(r.text), false, "no script tag anywhere on the page");
});