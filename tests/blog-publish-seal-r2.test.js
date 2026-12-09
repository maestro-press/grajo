/**
 * 116 R2 — the rest of the public blog: the settings seal, media, figures and the live charts.
 *
 * R1 sealed each post's canonical PUBLIC VIEW. R2 closes the other half of the same surface, because
 * `dashboard_settings`, `storage_files`, `data_case_studies`, `data_case_study_sections` and
 * `data_backends` all live in the bot-writable crow.db:
 *
 *   - `blog:settings`: ONE sealed record holding the values the owner SAVED (116 R3: the record stores
 *     values, not a digest of the rows, so a bot writing an untouched key cannot be blessed). The
 *     owner's own saves (dashboard Settings → Blog, Settings → Theme, the blog panel's songbook
 *     toggle, and the gateway's in-process `crow_blog_settings` / `crow_blog_customize_theme`) seal
 *     exactly the keys they wrote; a public page renders the sealed values, never the rows, so a bot
 *     rewriting `blog_title` or the podcast text changes nothing a visitor sees. A stdio blog server
 *     holds no seal and REFUSES those two tools' public-setting writes instead.
 *   - `/blog/media/:key`: only a key a SERVED post's sealed view names (its cover, or a link in its
 *     body). A row a bot flipped to published, or a published row edited afterwards, grants nothing.
 *   - `/blog/figures/:filename`: the section rule and the post rule are unchanged in shape, but both
 *     now require the post to serve, and — for a sealed post — the section to be one the seal binds.
 *   - `/blog/api/chart/*`, `/blog/api/geojson/*`: a section serves only while a SERVED post's
 *     verified seal binds it — same section, case study, project, `config` + `sql` digest and
 *     backend — and the dataset query then runs against the SEALED backend path, never the one
 *     `data_backends` names now.
 *
 * A pre-era install (no era record, no settings record) keeps rendering exactly what it renders
 * today; that is the same era file R1's reader uses, and nothing here writes one.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import http from "node:http";
import express from "express";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "blog-publish-seal-r2-"));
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
const ERA_FILE = join(SECRETS, "blog-publish-era.json");
// #355: the sealed-chart fixtures live in the case study's OWN project's `databases/` folder (and the
// other project's, for the repointing cases) — a chart can only be sealed against its own project's
// dataset. The shared `data/datasets/` folder is what the seal now REFUSES to bind.
let SEALED_DB = "";
let OTHER_DB = "";
const SHARED_DB = join(DATA, "datasets", "shared.db");

let db = null;
let seal = null;
let createBlogServer = null;
let Client = null;
let InMemoryTransport = null;
let actor = null;
let server = null;
let base = "";
const openServers = [];
/** key -> bytes, the object store this file serves media and figures from. */
const objects = new Map();
const ids = {};

// --- harness ---------------------------------------------------------------------------------

const textOf = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;

async function openBlog(options = {}) {
  const blog = createBlogServer(DB_FILE, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await blog.connect(serverTransport);
  const client = new Client({ name: "blog-publish-seal-r2", version: "0" });
  await client.connect(clientTransport);
  const entry = {
    blog,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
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

/** Create a post and publish it through the real confirm-token round trip. */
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

async function get(path, headers = {}) {
  const res = await fetch(base + path, { headers, redirect: "manual" });
  return { status: res.status, body: await res.text(), contentType: res.headers.get("content-type") };
}

const mediaPath = (key) => "/blog/media/" + key.replace(/%/g, "%25");

function settingsDoc() {
  try { return JSON.parse(readFileSync(SETTINGS_SEAL_FILE, "utf8")); } catch { return null; }
}

function sealsDoc() {
  try { return JSON.parse(readFileSync(SEALS_FILE, "utf8")); } catch { return null; }
}

/** One dataset file with a `metrics` table whose single row names the file. */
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

  // Two projects (data_backends.project_id references project_spaces), plus the data-dashboard's own
  // case-study tables as the optional bundle creates them (minimal: the columns the public readers
  // touch).
  const project = async (slug) => Number((await db.execute({
    sql: "INSERT INTO project_spaces (slug, name) VALUES (?, ?) RETURNING id",
    args: [slug, slug],
  })).rows[0].id);
  ids.project = await project("sealed-project");
  ids.otherProject = await project("the-project-a-bot-wants");
  // #355: each project's dataset lives in ITS OWN `databases/` folder, and one in the shared
  // `datasets/` folder that no sealed chart may bind.
  SEALED_DB = join(DATA, "projects", String(ids.project), "databases", "sealed.db");
  OTHER_DB = join(DATA, "projects", String(ids.otherProject), "databases", "other.db");
  makeDataset(SEALED_DB, "sealed");
  makeDataset(OTHER_DB, "other");
  makeDataset(SHARED_DB, "shared");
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
  ids.backend = await backend(ids.project, "sealed dataset", SEALED_DB);
  ids.otherBackend = await backend(ids.otherProject, "the project the bot wants", OTHER_DB);
  // #355 fixtures: a backend filed under the case study's project but pointing at ANOTHER project's
  // file, one pointing at the shared `datasets/` folder, and one filed under another project.
  ids.otherFileBackend = await backend(ids.project, "another project's file", OTHER_DB);
  ids.sharedBackend = await backend(ids.project, "the shared folder", SHARED_DB);
  ids.mistiedBackend = await backend(ids.otherProject, "filed under another project", OTHER_DB);

  const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const { blogEmbedApiRouter } = await import("../servers/gateway/routes/blog-embed-api.js");
  const storage = {
    async isAvailable() { return true; },
    async getObject(key, opts = {}) {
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

// --- the settings seal ------------------------------------------------------------------------

test("the dashboard's Blog save seals the public settings, and a bot's rewrite then renders the defaults", async () => {
  const section = (await import("../servers/gateway/dashboard/settings/sections/blog.js")).default;
  let redirected = null;
  const handled = await section.handleAction({
    action: "update_blog",
    db,
    req: { body: { blog_title: "Herons, sealed", blog_tagline: "Notes from the shallows", blog_author: "the owner" } },
    res: { redirectAfterPost: (url) => { redirected = url; } },
  });
  assert.equal(handled, true);
  assert.equal(redirected, "/dashboard/settings?section=blog");

  const doc = settingsDoc();
  assert.ok(doc, "the save wrote the settings record");
  assert.match(doc.digest, /^[0-9a-f]{64}$/);
  const { blogSettingsDigest } = seal;
  // 116 R3: the record holds the SEALED VALUES (what the owner submitted, every other public key at
  // its code default) — never a digest of the rows, which a bot can write.
  assert.equal(doc.digest, blogSettingsDigest(doc.settings), "the record is over the sealed values");
  assert.equal(doc.settings.blog_title, "Herons, sealed");
  assert.equal(doc.settings.blog_tagline, "Notes from the shallows");
  assert.equal(doc.settings.blog_author, "the owner");
  assert.equal(doc.settings.blog_podcast_language, "en", "a key the save did not submit is sealed at its default");
  assert.equal(SETTINGS_SEAL_FILE.startsWith(SECRETS), true, "and it lives in the host's secrets dir, not crow.db");

  assert.match((await get("/blog")).body, /Herons, sealed/, "the public index prints the sealed title");
  assert.match((await get("/blog/feed.xml")).body, /Herons, sealed/);

  // A contained bot has crow.db read-write: this is exactly its UPDATE.
  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'A bot title' WHERE key = 'blog_title'" });
  const index = await get("/blog");
  assert.equal(index.status, 200);
  assert.doesNotMatch(index.body, /A bot title/, "the bot's title is never printed");
  assert.match(index.body, /Herons, sealed/, "the previously SEALED title is what renders (116 R3)");
  assert.doesNotMatch((await get("/blog/feed.xml")).body, /A bot title/);

  // The owner's own save seals again, so their next title is the one that renders.
  await section.handleAction({
    action: "update_blog",
    db,
    req: { body: { blog_title: "Herons, sealed again" } },
    res: { redirectAfterPost: () => {} },
  });
  assert.match((await get("/blog")).body, /Herons, sealed again/);
});

test("the dashboard's Theme save seals too, and a bot's theme flip renders the default mode", async () => {
  const section = (await import("../servers/gateway/dashboard/settings/sections/theme.js")).default;
  const handled = await section.handleAction({
    action: "update_theme",
    db,
    req: { body: { theme_mode: "light", theme_serif: "true", theme_blog_mode: "" } },
    res: { redirectAfterPost: () => {} },
  });
  assert.equal(handled, true);
  assert.match((await get("/blog")).body, /<body class="[^"]*theme-light/, "the light mode renders on the page itself");

  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'dark' WHERE key = 'blog_theme_mode'" });
  const page = await get("/blog");
  assert.match(page.body, /<body class="[^"]*theme-light/, "a bot's theme flip does not reach the public page: the sealed mode renders");
  assert.match(page.body, /<body class="[^"]*theme-serif/, "and so does the sealed serif flag");
  assert.doesNotMatch(page.body, /A bot title/);
});

test("the gateway's in-process blog server seals its settings tools; a stdio server refuses them", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });

  const set = await owner.call("crow_blog_settings", { action: "set", title: "Set through the tools", podcast_language: "es" });
  assert.equal(set.isError, false, set.text);
  assert.match((await get("/blog")).body, /Set through the tools/);

  const css = await owner.call("crow_blog_customize_theme", { css: "body{outline:1px solid rebeccapurple}" });
  assert.equal(css.isError, false, css.text);
  assert.match((await get("/blog")).body, /rebeccapurple/, "custom CSS is a public setting, and it is sealed with the rest");

  // A stdio server (no seal installed) refuses BOTH, writes nothing, and says where they work.
  const { clearBlogPublishSeal } = await import("../servers/shared/blog-publish-seam.js");
  clearBlogPublishSeal();
  try {
    const stdio = await openBlog({ baseActor: actor.OWNER });
    const beforeRows = await rows("SELECT key, value FROM dashboard_settings WHERE key LIKE 'blog_%' ORDER BY key");
    const refusedSet = await stdio.call("crow_blog_settings", { action: "set", title: "A stdio title" });
    assert.equal(refusedSet.isError, true);
    assert.equal(refusedSet.text, "Settings refused: changing the public blog's settings needs the Crow dashboard or the gateway connection.");
    const refusedCss = await stdio.call("crow_blog_customize_theme", { css: "body{display:none}" });
    assert.equal(refusedCss.isError, true);
    assert.match(refusedCss.text, /needs the Crow dashboard or the gateway connection/);
    assert.deepEqual(await rows("SELECT key, value FROM dashboard_settings WHERE key LIKE 'blog_%' ORDER BY key"), beforeRows,
      "nothing was written");

    // Reading is still fine without a seal.
    const got = await stdio.call("crow_blog_settings", { action: "get" });
    assert.equal(got.isError, false, got.text);
  } finally {
    seal.installBlogPublishSeal();
  }
  const { blogSettingsSealInstalled } = await import("../servers/shared/blog-publish-seam.js");
  assert.equal(blogSettingsSealInstalled(), true, "the seal is installed again for the rest of this file");
});

test("a forged settings record renders the code defaults", async () => {
  const doc = settingsDoc();
  const forged = { ...doc, mac: `h1.${"0".repeat(16)}.${"a".repeat(64)}` };
  writeFileSync(SETTINGS_SEAL_FILE, JSON.stringify(forged), { mode: 0o600 });
  const page = await get("/blog");
  assert.match(page.body, /Crow Blog/, "the default title");
  assert.doesNotMatch(page.body, /Set through the tools/);
  // Put the owner's record back.
  writeFileSync(SETTINGS_SEAL_FILE, JSON.stringify(doc), { mode: 0o600 });
  assert.match((await get("/blog")).body, /Set through the tools/);
});

test("registry.json: the listing flag is a sealed setting too", async () => {
  const section = (await import("../servers/gateway/dashboard/settings/sections/blog.js")).default;
  const save = (body) => section.handleAction({ action: "update_blog", db, req: { body }, res: { redirectAfterPost: () => {} } });

  await save({ blog_listed: "false" });
  assert.equal((await get("/blog/registry.json")).status, 404, "not listed");

  // A bot flips the row: the sealed record no longer matches, so the page is not listed either.
  await db.execute({ sql: "UPDATE dashboard_settings SET value = 'true' WHERE key = 'blog_listed'" });
  assert.equal((await get("/blog/registry.json")).status, 404, "a bot's flip lists nothing");

  // The owner's save is what lists it.
  await save({ blog_listed: "true" });
  const listed = await get("/blog/registry.json");
  assert.equal(listed.status, 200);
  assert.match(listed.body, /post_count/);

  await save({ blog_listed: "false" });
  assert.equal((await get("/blog/registry.json")).status, 404, "and back off again");
});

// --- media ------------------------------------------------------------------------------------

const MEDIA = {
  cover: "blog/cover-heron.png",
  linked: "blog/in-the-text.png",
  linkedStored: "blog/audio.mp3",
  unlinked: "blog/never-mentioned.png",
};

test("media: a served post's sealed cover and body links are served; anything else is the same 404", async () => {
  for (const key of [MEDIA.cover, MEDIA.linked, MEDIA.linkedStored]) {
    objects.set(key, { bytes: Buffer.from(`bytes of ${key}`), mime: key.endsWith(".mp3") ? "audio/mpeg" : "image/png" });
    await db.execute({
      sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
            VALUES (?, ?, ?, 'crow-files', 'blog_post')`,
      args: [key, key.split("/").pop(), key.endsWith(".mp3") ? "audio/mpeg" : "image/png"],
    });
  }
  objects.set(MEDIA.unlinked, { bytes: Buffer.from("unused"), mime: "image/png" });
  await db.execute({
    sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
          VALUES (?, 'never-mentioned.png', 'image/png', 'crow-files', 'blog_post')`,
    args: [MEDIA.unlinked],
  });

  const owner = await openBlog({ baseActor: actor.OWNER });
  const post = await createAndPublish(owner.call, {
    title: "A post with pictures",
    content: `![cover](${mediaPath(MEDIA.linked)})\n\nAudio: storage:${MEDIA.linkedStored}`,
    tags: "essay",
    cover_image_key: MEDIA.cover,
  });
  ids.media = post;

  for (const key of [MEDIA.cover, MEDIA.linked, MEDIA.linkedStored]) {
    const r = await get(mediaPath(key));
    assert.equal(r.status, 200, `${key}: the served post's sealed view names it`);
  }
  const unlinked = await get(mediaPath(MEDIA.unlinked));
  assert.equal(unlinked.status, 404, "a key no post uses is not a grant");
  assert.equal(unlinked.body, "Not found");

  // The bot edits the published body: the row is no longer the owner's published text, so the key it
  // named is not a grant either.
  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: ["![x](/blog/media/blog/in-the-text.png)\n\nsomething else", post.id] });
  assert.equal((await get(mediaPath(MEDIA.linked))).status, 404, "an edited post grants nothing");
  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: [`![cover](${mediaPath(MEDIA.linked)})\n\nAudio: storage:${MEDIA.linkedStored}`, post.id] });
  assert.equal((await get(mediaPath(MEDIA.linked))).status, 200, "and the owner's own text serves again");
});

// --- charts and maps --------------------------------------------------------------------------

let chartSection = null;
let mapSection = null;
let unboundSection = null;

test("charts: a sealed post binds the sections its content references, and the query runs against the SEALED path", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });

  // The owner's draft first (the section needs the post's id to hang off).
  const created = await owner.call("crow_create_post", {
    title: "A chapter with a chart",
    content: "The data says everything.",
    tags: "research",
    visibility: "public",
  });
  assert.equal(created.isError, false, created.text);
  const postId = Number(/ID: (\d+)/.exec(created.text)?.[1]);

  const cs = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'Chapter study', ?) RETURNING id",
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
  unboundSection = await mkSection("chart", "Nobody links to me", { backend_id: ids.backend }, "SELECT metric, value FROM metrics");

  // The republish writes the figure wrappers the hydrator reads; only the first two are referenced.
  const content = [
    "The data says everything.",
    `<figure class="crow-chart" data-section-id="${chartSection}" data-metric="p95"></figure>`,
    `<figure class="crow-map" data-section-id="${mapSection}"></figure>`,
  ].join("\n\n");
  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: [content, postId] });

  const preview = await owner.call("crow_publish_post", { id: postId, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  const published = await owner.call("crow_publish_post", { id: postId, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  ids.chartPost = postId;

  const entry = sealsDoc().posts[String(postId)];
  assert.ok(entry.charts.length >= 2, `the seal binds both referenced sections: ${JSON.stringify(entry.charts)}`);
  const bound = entry.charts.find((c) => c[0] === chartSection);
  assert.equal(bound[1], caseStudyId, "the case study travels in the binding");
  assert.equal(bound[2], ids.project, "with the project it belonged to at publish time");
  assert.equal(bound[4], ids.backend, "and the backend");
  assert.equal(bound[5], SEALED_DB, "and the backend's stored path");
  assert.match(bound[3], /^[0-9a-f]{64}$/, "and the config+sql digest");

  // The section serves, and its data comes from the SEALED file.
  const config = await get(`/blog/api/chart/${chartSection}.json`);
  assert.equal(config.status, 200, config.body);
  assert.equal(JSON.parse(config.body).section_id, chartSection);
  const data = await get(`/blog/api/chart/${chartSection}/data.json`);
  assert.equal(data.status, 200, data.body);
  assert.deepEqual(JSON.parse(data.body).rows, [{ metric: "sealed", value: 1 }], "the sealed dataset's rows");

  // The section nobody's content references does not draw, even though its post is public.
  assert.equal((await get(`/blog/api/chart/${unboundSection}.json`)).status, 404);
  assert.equal((await get(`/blog/api/chart/${unboundSection}/data.json`)).status, 404);
  assert.equal((await get(`/blog/api/geojson/${unboundSection}.json`)).status, 404);
});

test("charts: repointing the backend row is refused, and the query never leaves the sealed path", async () => {
  // The bot points the backend the section names at ANOTHER project's dataset. 116 R3: the binding
  // records the sealed path and the readers compare it against the row's path NOW, so this is a 404
  // (never a query against the other file, and never the row's path instead of the sealed one).
  await db.execute({
    sql: "UPDATE data_backends SET connection_ref = ? WHERE id = ?",
    args: [JSON.stringify({ path: OTHER_DB }), ids.backend],
  });
  const data = await get(`/blog/api/chart/${chartSection}/data.json`);
  assert.equal(data.status, 404, data.body);
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404);
  await db.execute({
    sql: "UPDATE data_backends SET connection_ref = ? WHERE id = ?",
    args: [JSON.stringify({ path: SEALED_DB }), ids.backend],
  });
  assert.equal((await get(`/blog/api/chart/${chartSection}/data.json`)).status, 200, "restored");
});

test("charts: an edited section, a moved project or a swapped case study draws nothing", async () => {
  const original = (await rows("SELECT sql, config FROM data_case_study_sections WHERE id = ?", [chartSection]))[0];

  // (1) the SQL changes after publishing: a different chart than the owner published.
  await db.execute({ sql: "UPDATE data_case_study_sections SET sql = 'SELECT metric, value FROM metrics LIMIT 0' WHERE id = ?", args: [chartSection] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404);
  assert.equal((await get(`/blog/api/chart/${chartSection}/data.json`)).status, 404);
  assert.equal((await get(`/blog/figures/${chartSection}-0123456789abcdef.png`)).status, 404);
  await db.execute({ sql: "UPDATE data_case_study_sections SET sql = ? WHERE id = ?", args: [original.sql, chartSection] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 200, "restored");

  // (2) lane B's scenario: the case study is repointed at ANOTHER project.
  await db.execute({ sql: "UPDATE data_case_studies SET project_id = ? WHERE blog_post_id = ?", args: [ids.otherProject, ids.chartPost] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404, "another project's section is not the owner's chart");
  assert.equal((await get(`/blog/api/chart/${chartSection}/data.json`)).status, 404);
  assert.equal((await get(`/blog/api/geojson/${mapSection}.json`)).status, 404);
  await db.execute({ sql: "UPDATE data_case_studies SET project_id = ? WHERE blog_post_id = ?", args: [ids.project, ids.chartPost] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 200, "restored");

  // (3) the section is moved onto a different case study (and so a different binding).
  const other = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'Another study', ?) RETURNING id",
    args: [ids.project, ids.chartPost],
  });
  await db.execute({ sql: "UPDATE data_case_study_sections SET case_study_id = ? WHERE id = ?", args: [Number(other.rows[0].id), chartSection] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 404);
  await db.execute({ sql: "UPDATE data_case_study_sections SET case_study_id = ? WHERE id = ?", args: [Number((await rows("SELECT case_study_id FROM data_case_study_sections WHERE id = ?", [unboundSection]))[0].case_study_id), chartSection] });
  assert.equal((await get(`/blog/api/chart/${chartSection}.json`)).status, 200, "restored");
});

// --- #355: the seal-time project tie ------------------------------------------------------------

test("#355: a sealed chart binds only its own project's dataset, and the publish names every section it could not bind", async () => {
  const owner = await openBlog({ baseActor: actor.OWNER });
  const created = await owner.call("crow_create_post", {
    title: "A chapter with tied charts",
    content: "placeholder",
    tags: "research",
    visibility: "public",
  });
  assert.equal(created.isError, false, created.text);
  const postId = Number(/ID: (\d+)/.exec(created.text)?.[1]);
  const cs = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'Tied study', ?) RETURNING id",
    args: [ids.project, postId],
  });
  const caseStudyId = Number(cs.rows[0].id);
  const mkSection = async (title, backendId) => Number((await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title, config, sql)
          VALUES (?, 'chart', ?, ?, 'SELECT metric, value FROM metrics') RETURNING id`,
    args: [caseStudyId, title, JSON.stringify({ backend_id: backendId })],
  })).rows[0].id);

  // One chart a sealed section may draw, and the three ways a bot-writable row tries to widen it.
  const goodSection = await mkSection("the owner's own dataset", ids.backend);
  const otherFileSection = await mkSection("another project's file", ids.otherFileBackend);
  const sharedSection = await mkSection("the shared folder", ids.sharedBackend);
  const mistiedSection = await mkSection("a backend filed under another project", ids.mistiedBackend);

  await db.execute({
    sql: "UPDATE blog_posts SET content = ? WHERE id = ?",
    args: [[
      "The data says everything.",
      `<figure class="crow-chart" data-section-id="${goodSection}"></figure>`,
      `<figure class="crow-chart" data-section-id="${otherFileSection}"></figure>`,
      `<figure class="crow-chart" data-section-id="${sharedSection}"></figure>`,
      `<figure class="crow-chart" data-section-id="${mistiedSection}"></figure>`,
    ].join("\n\n"), postId],
  });

  const preview = await owner.call("crow_publish_post", { id: postId, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  const published = await owner.call("crow_publish_post", { id: postId, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  const text = published.text;

  // The publish is NOT failed by the untied sections, and the seal records only the one that used the
  // case study's own project's `databases/` file.
  const entry = sealsDoc().posts[String(postId)];
  assert.ok(entry, "the post is sealed");
  assert.deepEqual(entry.charts.map((c) => c[0]), [goodSection], `only the bound section is sealed: ${JSON.stringify(entry.charts)}`);
  assert.equal(entry.charts[0][5], SEALED_DB, "bound to the project's own dataset file");

  // The good chart serves; each refused one draws nothing at all.
  const good = await get(`/blog/api/chart/${goodSection}/data.json`);
  assert.equal(good.status, 200, good.body);
  assert.deepEqual(JSON.parse(good.body).rows, [{ metric: "sealed", value: 1 }]);
  for (const sectionId of [otherFileSection, sharedSection, mistiedSection]) {
    assert.equal((await get(`/blog/api/chart/${sectionId}.json`)).status, 404, `section ${sectionId}: not bound`);
    assert.equal((await get(`/blog/api/chart/${sectionId}/data.json`)).status, 404, `section ${sectionId}: no data`);
  }

  // The publish's own result names each unbound section with its fixed machine reason, so the bot can
  // tell the owner which chart will draw nothing.
  const named = (sectionId, reason) => new RegExp(`section ${sectionId} \\(case study ${caseStudyId}\\): ${reason}`);
  assert.match(text, named(otherFileSection, "other-project"), text);
  assert.match(text, named(sharedSection, "shared-dataset"), text);
  assert.match(text, named(mistiedSection, "project-mismatch"), text);
  assert.doesNotMatch(text, named(goodSection, "[a-z-]+"), "the bound section is not reported");
});

// --- figures ----------------------------------------------------------------------------------

test("figures: a sealed post's own figure serves while its body names it, and stops when the body changes", async () => {
  const post = ids.media;
  const name = `p${post.id}-0123456789abcdef.png`;
  objects.set(`figures/${name}`, { bytes: Buffer.from("post figure"), mime: "image/png" });
  const stored = (await rows("SELECT content FROM blog_posts WHERE id = ?", [post.id]))[0].content;
  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: [`<img src="/blog/figures/${name}">`, post.id] });
  // The body changed, so the seal no longer verifies: nothing about this post serves.
  assert.equal((await get(`/blog/figures/${name}`)).status, 404);
  // Publishing again seals the new body (and its figure name).
  const owner = await openBlog({ baseActor: actor.OWNER });
  const preview = await owner.call("crow_publish_post", { id: post.id, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  const published = await owner.call("crow_publish_post", { id: post.id, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  assert.equal((await get(`/blog/figures/${name}`)).status, 200, "the sealed body names it");
  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: [stored, post.id] });
  assert.equal((await get(`/blog/figures/${name}`)).status, 404, "a body edited after publishing names nothing");
});

test("figures: the section rule serves a figure only while the seal binds that section", async () => {
  const name = `${chartSection}-0123456789abcdef.png`;
  objects.set(`figures/${name}`, { bytes: Buffer.from("section figure"), mime: "image/png" });
  const r = await get(`/blog/figures/${name}`);
  assert.equal(r.status, 200, "a bound section's figure serves");
  assert.equal(r.body, "section figure");
  const unbound = await get(`/blog/figures/${unboundSection}-0123456789abcdef.png`);
  assert.equal(unbound.status, 404, "a section the seal does not bind serves nothing");
});

// --- the era, and the pre-era install ---------------------------------------------------------

test("pre-era: with no settings record and no era file, the rows render exactly as today", async () => {
  const saved = readFileSync(SETTINGS_SEAL_FILE, "utf8");
  try {
    rmSync(SETTINGS_SEAL_FILE, { force: true });
    rmSync(ERA_FILE, { force: true });
    seal.forgetBlogPublishFloors();
    assert.match((await get("/blog")).body, /Set through the tools/, "a pre-era install renders its own rows");
  } finally {
    writeFileSync(SETTINGS_SEAL_FILE, saved, { mode: 0o600 });
  }
});

test("converted: an install with no settings record renders the code defaults", async () => {
  const saved = readFileSync(SETTINGS_SEAL_FILE, "utf8");
  try {
    rmSync(SETTINGS_SEAL_FILE, { force: true });
    seal.writeBlogPublishEraState("converted");
    const page = await get("/blog");
    assert.match(page.body, /Crow Blog/, "the code default title");
    assert.doesNotMatch(page.body, /Set through the tools/);
    assert.doesNotMatch(page.body, /rebeccapurple/, "and no custom CSS either");
  } finally {
    rmSync(ERA_FILE, { force: true });
    writeFileSync(SETTINGS_SEAL_FILE, saved, { mode: 0o600 });
    seal.forgetBlogPublishFloors();
  }
  assert.match((await get("/blog")).body, /Set through the tools/, "restored");
});

test("pre-era: an unsealed published post still draws its chart and serves its media", async () => {
  // A post that was public before the seal existed (an install that has not reached the epoch).
  const key = "blog/pre-era-picture.png";
  objects.set(key, { bytes: Buffer.from("pre-era bytes"), mime: "image/png" });
  await db.execute({
    sql: `INSERT INTO storage_files (s3_key, original_name, mime_type, bucket, reference_type)
          VALUES (?, 'pre-era-picture.png', 'image/png', 'crow-files', 'blog_post')`,
    args: [key],
  });
  const post = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
          VALUES ('pre-era-chapter', 'A post from before', ?, 'x', 'published', 'public', datetime('now'))
          RETURNING id`,
    args: [`![p](${mediaPath(key)})\n\n<figure class="crow-chart" data-section-id="${unboundSection}"></figure>`],
  });
  const postId = Number(post.rows[0].id);
  const cs = await db.execute({
    sql: "INSERT INTO data_case_studies (project_id, title, blog_post_id) VALUES (?, 'Pre-era study', ?) RETURNING id",
    args: [ids.project, postId],
  });
  const section = await db.execute({
    sql: `INSERT INTO data_case_study_sections (case_study_id, section_type, title, config, sql)
          VALUES (?, 'chart', 'Pre-era chart', ?, 'SELECT metric, value FROM metrics') RETURNING id`,
    args: [Number(cs.rows[0].id), JSON.stringify({ backend_id: ids.backend })],
  });
  try {
    assert.equal(existsSync(ERA_FILE), false, "no era record: pre-era");
    assert.equal((await get("/blog/pre-era-chapter")).status, 200, "the unsealed post serves as today");
    assert.equal((await get(mediaPath(key))).status, 200, "and its media is served as today");
    assert.equal((await get(`/blog/api/chart/${Number(section.rows[0].id)}.json`)).status, 200,
      "and its chart resolves through the rows, as today");
    assert.equal((await get(`/blog/figures/${Number(section.rows[0].id)}-0123456789abcdef.png`)).status, 404,
      "the figure object was never stored here — the rule granted it, the store did not have it");
  } finally {
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [postId] });
    await db.execute({ sql: "DELETE FROM data_case_study_sections WHERE case_study_id = ?", args: [Number(cs.rows[0].id)] });
    await db.execute({ sql: "DELETE FROM data_case_studies WHERE id = ?", args: [Number(cs.rows[0].id)] });
  }
});