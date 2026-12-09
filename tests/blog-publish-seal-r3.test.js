/**
 * 116 R3 — the security-review fixes on top of R1/R2:
 *
 *  1. SETTINGS SEAL LAUNDERING. An owner save used to re-read EVERY `blog_*` row and seal the lot, so
 *     a value a bot wrote to a key the owner did not touch was blessed. The record now holds the
 *     VALUES: the previously sealed map (verified) + exactly the keys the action submitted; every
 *     other public key is its code default on a first seal. A public page renders the sealed values,
 *     and the owner's own forms render them too, so an unchanged submit re-seals what was sealed.
 *  2. THE SECTION DECIDES FIRST. `judgedSection` asks whether any live MAC-verified seal binds the
 *     section id before looking at the post its case study names now, so repointing a sealed section's
 *     case study onto an unsealed, pre-era-served post skips nothing.
 *  3. THE BACKEND PATH IS PART OF THE BINDING. A sealed chart/map is served only while
 *     `data_backends` still names the dataset file the owner published (R4: its real path, device and
 *     inode are sealed too); the geojson route re-reads it before forwarding `backend_id`.
 *  4. POSITIVE OWNER FOR SEALING. R4 made this absolute: a caller that is not a positive owner — a
 *     peer, an unmarked caller, a door token, a bot — writes NOTHING on publish and answers one fixed
 *     line, so no unsealed public post can be created through the tools at all.
 *  5. THE OWNER CLI (`scripts/cli/blog-publish-era.mjs`) converts the era (writing `converted` even
 *     when posts are held, R4) and prints every held post, escaped, pointing at the confirm page.
 *  6. `/blog/media` serves a SEALED key only from this instance's files bucket (or legacy `crow-files`).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import http from "node:http";
import express from "express";
import Database from "better-sqlite3";
import { ensureKey as ensureKeyCached } from "../servers/shared/token-mac.js";
import { PUBLIC_VIEW_COLUMNS as PUBLIC_VIEW_COLUMNS_CACHED } from "../servers/blog/public-view.js";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "blog-publish-seal-r3-"));
const DATA = join(tmp, "data");
const HOME = join(tmp, "home");
const CROW_HOME = join(tmp, "crow");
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
delete process.env.CROW_SKIP_CONFIRM_GATES;

const DB_FILE = join(DATA, "crow.db");
const SECRETS = join(CROW_HOME, "secrets");
const SEALS_FILE = join(SECRETS, "blog-publish-seals.json");
const SETTINGS_SEAL_FILE = join(SECRETS, "blog-settings-seal.json");
// #355: a sealed chart is bound only to its case study's OWN project's `databases/` file, so the
// fixtures live there (the other project's folder is the repointing target).
let SEALED_DB = "";
let OTHER_DB = "";
const CLI = join(ROOT, "scripts/cli/blog-publish-era.mjs");

let db = null;
let seal = null;
let createBlogServer = null;
let Client = null;
let InMemoryTransport = null;
let actor = null;
let server = null;
let base = "";
const openServers = [];
const objects = new Map();
const requested = [];
const ids = {};

// --- harness ---------------------------------------------------------------------------------

const textOf = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;

async function openBlog(options = {}) {
  const blog = createBlogServer(DB_FILE, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await blog.connect(serverTransport);
  const client = new Client({ name: "blog-publish-seal-r3", version: "0" });
  await client.connect(clientTransport);
  const entry = {
    blog,
    async call(name, args = {}, meta) {
      const params = { name, arguments: args };
      if (meta) params._meta = { "crow/actor": meta };
      const r = await client.callTool(params);
      return { text: textOf(r), isError: !!r.isError };
    },
    async close() {
      try { await client.close(); } catch { /* gone */ }
      try { await blog.close(); } catch { /* gone */ }
    },
  };
  openServers.push(entry);
  return entry;
}

async function createAndPublish(call, { title, content, tags, visibility = "public", cover_image_key } = {}) {
  const created = await call("crow_create_post", { title, content, tags, visibility, cover_image_key });
  assert.equal(created.isError, false, created.text);
  const id = Number(/ID: (\d+)/.exec(created.text)?.[1]);
  const preview = await call("crow_publish_post", { id, confirm_token: "" });
  assert.equal(preview.isError, false, preview.text);
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  assert.ok(token, `the preview carries a confirm token: ${preview.text}`);
  const published = await call("crow_publish_post", { id, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  return { id, slug: (await rows("SELECT slug FROM blog_posts WHERE id = ?", [id]))[0].slug };
}

async function get(path) {
  const res = await fetch(base + path, { redirect: "manual" });
  return { status: res.status, body: await res.text() };
}

const mediaPath = (key) => "/blog/media/" + key.replace(/%/g, "%25");

function settingsDoc() {
  try { return JSON.parse(readFileSync(SETTINGS_SEAL_FILE, "utf8")); } catch { return null; }
}

function sealsDoc() {
  try { return JSON.parse(readFileSync(SEALS_FILE, "utf8")); } catch { return null; }
}

function makeDataset(path, label) {
  mkdirSync(dirname(path), { recursive: true });
  const d = new Database(path);
  try {
    d.exec("CREATE TABLE metrics (metric TEXT, value REAL)");
    d.prepare("INSERT INTO metrics (metric, value) VALUES (?, ?)").run(label, 1);
  } finally {
    d.close();
  }
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });

  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  ({ createBlogServer } = await import("../servers/blog/server.js"));
  ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
  ({ InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js"));
  actor = await import("../servers/research/actor.js");
  const { ensureKey } = await import("../servers/shared/token-mac.js");
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  seal = await import("../servers/shared/blog-publish-seal.js");

  const project = async (slug) => Number((await db.execute({
    sql: "INSERT INTO project_spaces (slug, name) VALUES (?, ?) RETURNING id",
    args: [slug, slug],
  })).rows[0].id);
  ids.project = await project("r3-project");
  ids.otherProject = await project("r3-other-project");
  SEALED_DB = join(DATA, "projects", String(ids.project), "databases", "sealed.db");
  OTHER_DB = join(DATA, "projects", String(ids.otherProject), "databases", "other.db");
  makeDataset(SEALED_DB, "sealed");
  makeDataset(OTHER_DB, "other");
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS data_case_studies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      blog_post_id INTEGER,
      display_order INTEGER DEFAULT 0,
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
  const backend = async (projectId, name, path) => Number((await db.execute({
    sql: "INSERT INTO data_backends (project_id, name, backend_type, connection_ref, status) VALUES (?, ?, 'sqlite', ?, 'connected') RETURNING id",
    args: [projectId, name, JSON.stringify({ path })],
  })).rows[0].id);
  ids.backend = await backend(ids.project, "r3 sealed dataset", SEALED_DB);
  ids.otherBackend = await backend(ids.otherProject, "r3 other dataset", OTHER_DB);

  const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const { blogEmbedApiRouter } = await import("../servers/gateway/routes/blog-embed-api.js");
  const storage = {
    async isAvailable() { return true; },
    async getObject(key, opts = {}) {
      requested.push({ key, bucket: opts.bucket || null });
      const o = objects.get(key);
      if (!o) throw new Error("Object not found");
      return { stream: Readable.from([o.bytes]), stat: { size: o.bytes.length, metaData: { "content-type": o.mime } } };
    },
  };
  const app = express();
  app.use(express.json());
  app.use(blogEmbedApiRouter({ storage }));
  app.use(songbookRouter());
  app.use(blogPublicRouter({ storage }));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const entry of openServers) await entry.close();
  try { server?.close(); } catch { /* gone */ }
  try { db?.close?.(); } catch { /* gone */ }
  rmSync(tmp, { recursive: true, force: true });
});

// --- 1. settings seal laundering --------------------------------------------------------------

test("settings: a bot's unsubmitted tagline and CSS are never blessed by an owner Theme save", async () => {
  const blog = (await import("../servers/gateway/dashboard/settings/sections/blog.js")).default;
  const theme = (await import("../servers/gateway/dashboard/settings/sections/theme.js")).default;
  const save = (section, action, body) => section.handleAction({
    action, db, req: { body }, res: { redirectAfterPost: () => {} },
  });

  await save(blog, "update_blog", { blog_title: "Sealed title", blog_tagline: "Sealed tagline", blog_author: "owner" });
  let page = await get("/blog");
  assert.match(page.body, /Sealed title/);
  assert.match(page.body, /Sealed tagline/);

  // A bot writes the tagline and a custom CSS row the owner never submitted.
  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'bot tagline' WHERE key = 'blog_tagline'" });
  await db.execute({
    sql: "INSERT INTO dashboard_settings (key, value) VALUES ('blog_custom_css', 'body{background:url(bot)}')",
  });
  page = await get("/blog");
  assert.doesNotMatch(page.body, /bot tagline/);
  assert.match(page.body, /Sealed tagline/, "the sealed tagline still renders");

  // The owner saves ONLY the Theme form: nothing about the tagline or CSS.
  await save(theme, "update_theme", { theme_mode: "light", theme_serif: "true", theme_blog_mode: "" });
  page = await get("/blog");
  assert.match(page.body, /theme-light/);
  assert.doesNotMatch(page.body, /bot tagline/, "the Theme save did not bless the bot's tagline");
  assert.match(page.body, /Sealed tagline/);
  assert.doesNotMatch(page.body, /url\(bot\)/, "nor the bot's custom CSS");
  const doc = settingsDoc();
  assert.equal(doc.settings.blog_tagline, "Sealed tagline", "the record still holds the owner's value");
  assert.equal(doc.settings.blog_custom_css, "", "the unsubmitted CSS is the code default");
});

test("settings: the Blog form renders SEALED values, and an unchanged submit re-seals them", async () => {
  const blog = (await import("../servers/gateway/dashboard/settings/sections/blog.js")).default;
  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'Bot title' WHERE key = 'blog_title'" });

  const html = await blog.render({ db, lang: "en" });
  assert.match(html, /value="Sealed title"/, "the form is filled from the sealed record");
  assert.match(html, /value="Sealed tagline"/);
  assert.doesNotMatch(html, /Bot title/, "never from the row a bot wrote");

  // The owner submits the form unchanged (every field the form shows).
  await blog.handleAction({
    action: "update_blog",
    db,
    req: { body: { blog_title: "Sealed title", blog_tagline: "Sealed tagline", blog_author: "owner", blog_listed: "false" } },
    res: { redirectAfterPost: () => {} },
  });
  const doc = settingsDoc();
  assert.equal(doc.settings.blog_title, "Sealed title");
  assert.equal(doc.settings.blog_tagline, "Sealed tagline");
  const page = await get("/blog");
  assert.match(page.body, /Sealed title/);
  assert.doesNotMatch(page.body, /Bot title/, "the row a bot wrote is still not sealed");

  // The owner's own new value is what seals next.
  await blog.handleAction({
    action: "update_blog",
    db,
    req: { body: { blog_title: "Sealed title", blog_tagline: "Owner tagline v2", blog_author: "owner", blog_listed: "false" } },
    res: { redirectAfterPost: () => {} },
  });
  assert.match((await get("/blog")).body, /Owner tagline v2/);
});

test("settings: the tool path seals only what it submitted, and the get echoes the sealed values", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });
  // A bot's row write after the last owner save: never what the tool reports or the page renders.
  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'bot tagline again' WHERE key = 'blog_tagline'" });

  const set = await owner.call("crow_blog_settings", { action: "set", tagline: "Tool tagline" });
  assert.equal(set.isError, false, set.text);
  let page = await get("/blog");
  assert.match(page.body, /Tool tagline/);
  assert.doesNotMatch(page.body, /bot tagline again/);
  assert.doesNotMatch(page.body, /url\(bot\)/, "the bot's CSS row was not submitted, so it stays unsealed");

  const got = await owner.call("crow_blog_settings", { action: "get" });
  assert.equal(got.isError, false, got.text);
  assert.match(got.text, /Tagline: Tool tagline/);
  assert.doesNotMatch(got.text, /bot tagline again/);

  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'another bot tagline' WHERE key = 'blog_tagline'" });
  assert.match((await get("/blog")).body, /Tool tagline/);
  assert.match((await owner.call("crow_blog_settings", { action: "get" })).text, /Tagline: Tool tagline/);

  const css = await owner.call("crow_blog_customize_theme", { css: "body{outline:1px solid seagreen}" });
  assert.equal(css.isError, false, css.text);
  assert.match((await get("/blog")).body, /seagreen/);
});

// --- 4. positive owner for sealing ------------------------------------------------------------

test("positive owner: a peer, an unknown caller and a bot publish nothing and seal nothing", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });
  const draft = await owner.call("crow_create_post", { title: "A draft nobody should seal", content: "body", visibility: "public" });
  const draftId = Number(/ID: (\d+)/.exec(draft.text)?.[1]);

  // 116 R4: publishing is the owner's act in every era. A peer and an unidentified caller still create
  // drafts (unchanged), but the publish writes NOTHING — the row stays a draft, no seal is recorded, and
  // the answer is the one fixed owner-publish line.
  for (const [label, baseActor] of [["peer", { kind: "peer" }], ["unknown", actor.UNKNOWN]]) {
    const e = await openBlog({ baseActor });
    const created = await e.call("crow_create_post", { title: `A ${label} post`, content: "body", visibility: "public" });
    const id = Number(/ID: (\d+)/.exec(created.text)?.[1]);
    const refused = await e.call("crow_publish_post", { id, confirm_token: "" });
    assert.equal(refused.isError, true, label);
    assert.equal(refused.text,
      "Only the owner can publish a post: ask them to publish it from the Blog page in the Crow dashboard.", label);
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [id]))[0].status, "draft", `${label}: nothing was published`);
    assert.equal(sealsDoc()?.posts?.[String(id)], undefined, `${label}: nothing sealed`);
  }

  // A bot is refused before the handler runs.
  const bot = await openBlog({ baseActor: { kind: "bot", id: "r3-seal-bot" } });
  const botPublish = await bot.call("crow_publish_post", { id: draftId, confirm_token: "" });
  assert.equal(botPublish.isError, true);
  assert.match(botPublish.text, /for the owner only/);
  assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [draftId]))[0].status, "draft");

  // The settings writes are refused outright for a non-owner; the record does not move.
  const before = readFileSync(SETTINGS_SEAL_FILE, "utf8");
  for (const [label, baseActor] of [["peer", { kind: "peer" }], ["unknown", actor.UNKNOWN], ["bot", { kind: "bot", id: "r3-settings-bot" }]]) {
    const e = await openBlog({ baseActor });
    const refusedSet = await e.call("crow_blog_settings", { action: "set", title: `${label} title` });
    assert.equal(refusedSet.isError, true, label);
    const refusedCss = await e.call("crow_blog_customize_theme", { css: "body{display:none}" });
    assert.equal(refusedCss.isError, true, label);
  }
  assert.equal(readFileSync(SETTINGS_SEAL_FILE, "utf8"), before, "no settings record was written");

  // The owner path seals.
  const ownerPublish = await owner.call("crow_publish_post", { id: draftId, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(ownerPublish.text)?.[1];
  const done = await owner.call("crow_publish_post", { id: draftId, confirm_token: token });
  assert.equal(done.isError, false, done.text);
  assert.ok(sealsDoc()?.posts?.[String(draftId)], "the owner's publish seals");
});

// --- 2 + 3. the section decides first; the backend path is part of the binding -----------------

let chartSection = null;
let mapSection = null;
let chartPostId = null;

test("charts: repointing a sealed section's case study at an UNSEALED post draws nothing, and a repointed backend path 404s", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });
  const created = await owner.call("crow_create_post", {
    title: "A sealed chapter",
    content: "The data says everything.",
    tags: "research",
    visibility: "public",
  });
  const postId = Number(/ID: (\d+)/.exec(created.text)?.[1]);
  chartPostId = postId;

  const cs = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'R3 study', ?) RETURNING id",
    args: [ids.project, postId],
  });
  const caseStudyId = Number(cs.rows[0].id);
  const mkSection = async (type, title, config, sql) => Number((await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title, config, sql)
          VALUES (?, ?, ?, ?, ?) RETURNING id`,
    args: [caseStudyId, type, title, JSON.stringify(config), sql],
  })).rows[0].id);
  chartSection = await mkSection("chart", "P95", { backend_id: ids.backend, metric: "p95" }, "SELECT metric, value FROM metrics");
  mapSection = await mkSection("map", "A map", { backend_id: ids.backend, metric: "p95" }, null);

  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [[
      "The data says everything.",
      `<figure class="crow-chart" data-section-id="${chartSection}" data-metric="p95"></figure>`,
      `<figure class="crow-map" data-section-id="${mapSection}"></figure>`,
    ].join("\n\n"), postId],
  });

  const preview = await owner.call("crow_publish_post", { id: postId, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  const published = await owner.call("crow_publish_post", { id: postId, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  assert.ok(sealsDoc().posts[String(postId)].charts.some((c) => c[0] === chartSection));

  // A figure object exists, and it serves while the binding holds.
  const figure = `${chartSection}-0123456789abcdef.png`;
  objects.set(`figures/${figure}`, { bytes: Buffer.from("r3 figure"), mime: "image/png" });
  assert.equal((await get(`/blog/figures/${figure}`)).status, 200);

  // An unsealed post the case study is repointed at (pre-era served, so the old row-based rule would
  // have granted the section through it).
  const unsealed = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
          VALUES ('r3-unsealed', 'An unsealed post', 'nothing', 'x', 'published', 'public', datetime('now'))
          RETURNING id`,
    args: [],
  });
  const unsealedId = Number(unsealed.rows[0].id);
  await db.execute({ sql: "UPDATE data_case_studies SET blog_post_id = ? WHERE id = ?", args: [unsealedId, caseStudyId] });

  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404, "config");
  assert.equal((await get(`/blog/api/chart/${chartSection}/data.json`)).status, 404, "data");
  assert.equal((await get(`/blog/api/geojson/${mapSection}.json`)).status, 404, "geojson");
  assert.equal((await get(`/blog/figures/${figure}`)).status, 404, "figure");

  // Restore the binding's own post: it serves again.
  await db.execute({ sql: "UPDATE data_case_studies SET blog_post_id = ? WHERE id = ?", args: [postId, caseStudyId] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 200, "restored");

  // A sealed section whose backend row now names ANOTHER dataset draws nothing (the geojson route
  // re-reads the row before forwarding `backend_id`, and every reader compares the path).
  await db.execute({
    sql: "UPDATE data_backends SET connection_ref = ? WHERE id = ?",
    args: [JSON.stringify({ path: OTHER_DB }), ids.backend],
  });
  assert.equal((await get(`/blog/api/geojson/${mapSection}.json`)).status, 404, "geojson after a repointed backend");
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404, "config after a repointed backend");
  assert.equal((await get(`/blog/api/chart/${chartSection}/data.json`)).status, 404, "data after a repointed backend");
  await db.execute({
    sql: "UPDATE data_backends SET connection_ref = ? WHERE id = ?",
    args: [JSON.stringify({ path: SEALED_DB }), ids.backend],
  });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 200, "restored");
});

// --- 6. `/blog/media` bucket ------------------------------------------------------------------

test("media: a sealed post's key is served only from this instance's files bucket, never a row pointing elsewhere", async () => {
  const allowed = "r3/allowed.png";
  const elsewhere = "r3/elsewhere.png";
  for (const key of [allowed, elsewhere]) {
    objects.set(key, { bytes: Buffer.from(`bytes of ${key}`), mime: "image/png" });
  }
  await db.execute({
    sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
          VALUES (?, 'allowed.png', 'image/png', 'crow-files', 'blog_post')`,
    args: [allowed],
  });
  await db.execute({
    sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
          VALUES (?, 'elsewhere.png', 'image/png', 'another-bucket', 'blog_post')`,
    args: [elsewhere],
  });

  const owner = await openBlog({ baseActor: actor.OWNER });
  const post = await createAndPublish(owner.call, {
    title: "A sealed post with media",
    content: `![a](${mediaPath(allowed)})\n\n![b](${mediaPath(elsewhere)})`,
    visibility: "public",
  });
  assert.ok(sealsDoc().posts[String(post.id)], "the post is sealed");

  const ok = await get(mediaPath(allowed));
  assert.equal(ok.status, 200, "the files bucket row serves");
  assert.equal(requested.at(-1).bucket, "crow-files");

  const refused = await get(mediaPath(elsewhere));
  assert.equal(refused.status, 404, "a sealed key whose row points at another bucket is refused");
  assert.equal(requested.some((r) => r.key === elsewhere), false, "and is never fetched");

  // `storage_files.s3_key` is UNIQUE, so the row's bucket is the only choice there is; pointing it back
  // at this instance's files bucket is what makes the key serve.
  await db.execute({ sql: "UPDATE storage_files SET bucket = 'crow-files' WHERE s3_key = ?", args: [elsewhere] });
  assert.equal((await get(mediaPath(elsewhere))).status, 200);
  assert.equal(requested.at(-1).bucket, "crow-files");
});

// --- 5. the owner CLI -------------------------------------------------------------------------

test("the owner era CLI shows the held posts, converts with them held, and prints them escaped", () => {
  const fxHome = join(tmp, "cli-home");
  const fxData = join(fxHome, "data");
  mkdirSync(fxData, { recursive: true });
  const fxDb = join(fxData, "crow.db");
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_HOME: fxHome, CROW_DATA_DIR: fxData, CROW_DB_PATH: fxDb },
    stdio: "pipe",
    cwd: ROOT,
  });
  const handle = new Database(fxDb);
  const title = "A title \u001b[31mwith escapes";
  handle.prepare(
    `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
     VALUES ('cli-post', ?, 'body', 'x', 'published', 'public', datetime('now'))`,
  ).run(title);
  handle.close();

  const env = {
    ...process.env, HOME: join(tmp, "cli-user"), CROW_HOME: fxHome, CROW_DATA_DIR: fxData, CROW_DB_PATH: fxDb,
  };
  const run = (arg) => spawnSync(process.execPath, [CLI, arg], { env, cwd: ROOT, encoding: "utf8" });

  const show = run("--show");
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /unsealed published public posts: 1/);
  assert.match(show.stdout, /#1/);
  assert.match(show.stdout, /A title \\u001b\[31mwith escapes/, "the title is escaped");
  assert.match(show.stdout, /dashboard\/blog\/confirm-public/, "it points at the owner's confirm page");
  assert.match(show.stdout, /settings are sealed too/, "and carries the settings note");
  assert.equal(show.stdout.includes("\u001b"), false, "no raw control character reaches the terminal");

  // 116 R4: the conversion is the owner's decision and it no longer waits for every post to be sealed. It
  // writes `converted` (the same record the gateway's boot writes) and prints the posts that are now HELD.
  const converted = run("--convert");
  assert.equal(converted.status, 0, converted.stderr);
  assert.match(converted.stdout, /converted: the public blog now serves only posts the owner sealed/);
  assert.match(converted.stdout, /held \(not served until the owner confirms them\): 1/);
  assert.match(converted.stdout, /A title \\u001b\[31mwith escapes/, "the held title is escaped");
  assert.match(converted.stdout, /dashboard\/blog\/confirm-public/, "and points at the confirm page");
  assert.equal(converted.stdout.includes("\u001b"), false, "no raw control character reaches the terminal");
  const era = JSON.parse(readFileSync(join(fxHome, "secrets", "blog-publish-era.json"), "utf8"));
  assert.equal(era.state, "converted", "the era is converted even though a post is held");

  // Second run: `converted` is final and nothing else is written; the post is still listed as held.
  const again = run("--show");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /era:        converted/);
  assert.match(again.stdout, /unsealed published public posts: 1/);

  // Seal that post (the owner's publish, in the fixture's own home): it is no longer held.
  ensureKeyCached({ allowCreate: true, crowHome: fxHome, mirrorConverted: false, h1ValuesExist: false });
  const read = new Database(fxDb, { readonly: true });
  const row = read.prepare(`SELECT ${PUBLIC_VIEW_COLUMNS_CACHED} FROM blog_posts WHERE id = 1`).get();
  read.close();
  seal.sealPublicPost(row, { crowHome: fxHome });
  const sealed = run("--show");
  assert.equal(sealed.status, 0, sealed.stderr);
  assert.match(sealed.stdout, /unsealed published public posts: 0/);
});