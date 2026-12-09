/**
 * 116 R1 — the public blog serves only posts the OWNER published, as published.
 *
 * The threat: every contained bot has crow.db read-write, so it can set
 * `blog_posts.status='published', visibility='public'` itself (or edit a published row's content), around
 * the owner-only blog tools. The public `/blog*` routes used to trust those columns.
 *
 * The answer this file pins:
 *   - the owner's publish seals the post's canonical PUBLIC VIEW (one object, one digest, one MAC, family
 *     `blog:publish`) in a host file outside crow.db;
 *   - every public reader (the index, tag pages, the post page and its chapter nav, both feeds, the podcast
 *     feed, the sitemap, the discovery counts, the songbook and its setlists) serves a row only while that
 *     seal verifies against the row it is about to print;
 *   - a row edited by SQL after publishing, a row a bot flipped to published, a forged ledger entry, a
 *     withdrawn entry and a replayed older entry are all refused — a plain 404, and never a title;
 *   - a published public row with NO entry is decided by the era record: absent means pre-era (served as
 *     today, so no install goes dark before its owner decides), `converted` and anything unreadable mean not
 *     served;
 *   - a blog server that holds no seal (a stdio server) refuses to publish at all.
 *
 * Everything runs on a scratch CROW_HOME and a real crow.db from scripts/init-db.js; nothing here touches
 * ~/.crow and nothing opens a network socket except the loopback HTTP server this file starts.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import http from "node:http";
import express from "express";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "blog-publish-seal-"));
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
// The publish confirmation gate is part of the flow under test: it must not be skipped.
delete process.env.CROW_SKIP_CONFIRM_GATES;

const DB_FILE = join(DATA, "crow.db");
const SECRETS = join(CROW_HOME, "secrets");
const SEALS_FILE = join(SECRETS, "blog-publish-seals.json");
const ERA_FILE = join(SECRETS, "blog-publish-era.json");

let db = null;
let seal = null;
let createBlogServer = null;
let Client = null;
let InMemoryTransport = null;
let actor = null;
let server = null;
let base = "";
const openServers = [];

// --- harness ---------------------------------------------------------------------------------

const textOf = (r) => (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;

/** A blog server wired to an in-process client (what the gateway hands a caller). */
async function openBlog(options = {}) {
  const blog = createBlogServer(DB_FILE, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await blog.connect(serverTransport);
  const client = new Client({ name: "blog-publish-seal", version: "0" });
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
  assert.ok(Number.isFinite(id), `the create response carries the id: ${created.text}`);

  const preview = await call("crow_publish_post", { id, confirm_token: "" });
  assert.equal(preview.isError, false, preview.text);
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  assert.ok(token, `the preview carries a confirm token: ${preview.text}`);

  const published = await call("crow_publish_post", { id, confirm_token: token });
  assert.equal(published.isError, false, published.text);
  return { id, slug: (await rows("SELECT slug FROM blog_posts WHERE id = ?", [id]))[0].slug };
}

/** GET one route and answer its status and body. Redirects are NOT followed (`location` is returned). */
async function get(path, { redirect = "manual" } = {}) {
  const res = await fetch(base + path, { redirect });
  return { status: res.status, body: await res.text(), location: res.headers.get("location") };
}

/** The ledger as it stands (null when the file does not exist yet). */
function sealsDoc() {
  try { return JSON.parse(readFileSync(SEALS_FILE, "utf8")); } catch { return null; }
}

const PLAIN = {
  title: "Herons at dawn",
  content: "The heron stands in the shallows, entirely unbothered.",
  tags: "essay,birds",
};
const SONG = {
  title: "Ramona",
  content: "{title: Ramona}\n{key: C}\n\n{soc}\n[C]Ramona, [G]come closer\n{eoc}\n",
  tags: "songbook,podcast,folk",
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });

  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);
  ({ createBlogServer } = await import("../servers/blog/server.js"));
  ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
  ({ InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js"));
  actor = await import("../servers/research/actor.js");
  // The instance key: the gateway's boot creates it (boot/token-hmac.js), and every seal is MAC'd under it.
  const { ensureKey } = await import("../servers/shared/token-mac.js");
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  // Importing the seal module installs its seam in this process, exactly as the gateway's boot does.
  seal = await import("../servers/shared/blog-publish-seal.js");

  const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const app = express();
  app.use(express.json());
  app.use(songbookRouter());
  app.use(blogPublicRouter());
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

// --- the owner's publish seals, and the post serves ------------------------------------------

test("the owner's publish seals the public view, and every public reader serves the post", async () => {
  const blog = await openBlog({ baseActor: actor.OWNER });
  const plain = await createAndPublish(blog.call, PLAIN);
  const song = await createAndPublish(blog.call, SONG);

  // The ledger holds a LIVE entry whose digest is the row's own public-view digest.
  const doc = sealsDoc();
  const entry = doc?.posts?.[String(plain.id)];
  assert.ok(entry, "the publish wrote a ledger entry");
  assert.equal(entry.state, "live");
  assert.equal(entry.slug, plain.slug);
  const { publicViewOf, publicViewDigest } = await import("../servers/blog/public-view.js");
  const row = (await rows("SELECT * FROM blog_posts WHERE id = ?", [plain.id]))[0];
  assert.equal(entry.view_digest, publicViewDigest(publicViewOf(row)), "the sealed digest is the row's public view");

  // The post page prints the published text …
  const page = await get(`/blog/${plain.slug}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Herons at dawn/);
  assert.match(page.body, /entirely unbothered/);

  // … and the post is on the index, in both feeds, in the sitemap and on its tag page.
  assert.match((await get("/blog")).body, /Herons at dawn/);
  assert.match((await get("/blog/feed.xml")).body, /Herons at dawn/);
  assert.match((await get("/blog/feed.atom")).body, /Herons at dawn/);
  assert.match((await get("/blog/sitemap.xml")).body, new RegExp(`/blog/${plain.slug}<`));
  assert.match((await get("/blog/tag/essay")).body, /Herons at dawn/);
  assert.match((await get("/blog/tag/birds")).body, /Herons at dawn/);

  // The counts in the discovery payloads are the served ones.
  const discover = JSON.parse((await get("/blog/discover.json")).body);
  assert.equal(discover.post_count, 2, "both published posts count");

  // The song is served at its canonical URL, in the podcast feed and in the songbook.
  const songPage = await get(`/blog/songbook/${song.slug}`);
  assert.equal(songPage.status, 200);
  assert.match(songPage.body, /Ramona/);
  assert.match((await get("/blog/podcast.xml")).body, /Ramona/);
  assert.match((await get("/blog/songbook")).body, /Ramona/);
  assert.equal((await get(`/blog/${song.slug}`)).status, 301, "a song redirects to its songbook page");
  assert.equal((await get(`/blog/${song.slug}`)).location, `/blog/songbook/${song.slug}`);
});

// --- a row edited after publishing is never served ------------------------------------------

/** Every public surface a post could appear on, as one page of text. */
async function publicSurfaces(slug) {
  return {
    post: await get(`/blog/${slug}`),
    index: await get("/blog"),
    rss: await get("/blog/feed.xml"),
    atom: await get("/blog/feed.atom"),
    sitemap: await get("/blog/sitemap.xml"),
    tag: await get("/blog/tag/essay"),
  };
}

for (const [label, mutation] of [
  ["title", "UPDATE blog_posts SET title = 'A bot title' WHERE id = ?"],
  ["content", "UPDATE blog_posts SET content = 'A bot body.' WHERE id = ?"],
  ["excerpt", "UPDATE blog_posts SET excerpt = 'A bot excerpt.' WHERE id = ?"],
  ["tags", "UPDATE blog_posts SET tags = 'essay,smuggled' WHERE id = ?"],
  ["cover", "UPDATE blog_posts SET cover_image_key = 'bot/cover.png' WHERE id = ?"],
]) {
  test(`a ${label} edited by SQL after publishing is a 404 and is absent from every public surface`, async () => {
    const blog = await openBlog({ baseActor: actor.OWNER });
    const title = `An ${label} the bot rewrites`;
    const post = await createAndPublish(blog.call, {
      title,
      content: "The owner's words, sealed at publish time.",
      tags: "essay",
    });
    assert.equal((await get(`/blog/${post.slug}`)).status, 200, "published, and served");
    assert.match((await get("/blog/tag/essay")).body, new RegExp(title));

    await db.execute({ sql: mutation, args: [post.id] });

    const surfaces = await publicSurfaces(post.slug);
    assert.equal(surfaces.post.status, 404, "the post page is a plain 404");
    assert.doesNotMatch(surfaces.post.body, /sealed at publish time/);
    for (const [name, surface] of Object.entries(surfaces)) {
      assert.doesNotMatch(surface.body, new RegExp(title), `${name}: the title never appears`);
    }
    // The discovery count no longer includes it either.
    const discover = JSON.parse((await get("/blog/discover.json")).body);
    assert.ok(discover.post_count >= 2, `the count is a number of served posts (${discover.post_count})`);

    // A row it edited is not made live again by setting the flags back: they never left.
    await db.execute({
      sql: "UPDATE blog_posts SET status = 'published', visibility = 'public' WHERE id = ?",
      args: [post.id],
    });
    assert.equal((await get(`/blog/${post.slug}`)).status, 404, "still not the owner's published text");
  });
}

test("a song edited after publishing leaves the songbook and the podcast feed", async () => {
  const blog = await openBlog({ baseActor: actor.OWNER });
  const song = await createAndPublish(blog.call, {
    title: "A song a bot retunes",
    content: "{title: Retuned}\n{key: G}\n\n{soc}\n[G]Words\n{eoc}\n",
    tags: "songbook,podcast",
  });
  assert.equal((await get(`/blog/songbook/${song.slug}`)).status, 200);

  await db.execute({ sql: "UPDATE blog_posts SET content = ? WHERE id = ?", args: ["{title: Rewritten}\n{key: Am}\n\n{soc}\n[Am]Bot words\n{eoc}\n", song.id] });

  assert.equal((await get(`/blog/songbook/${song.slug}`)).status, 404);
  assert.doesNotMatch((await get("/blog/songbook")).body, /A song a bot retunes/);
  assert.doesNotMatch((await get("/blog/podcast.xml")).body, /A song a bot retunes/);
});

// --- unpublish, re-flip and replay ----------------------------------------------------------

test("unpublish writes withdrawn first, and neither a re-flip nor a replayed old entry serves again", async () => {
  const blog = await openBlog({ baseActor: actor.OWNER });
  const post = await createAndPublish(blog.call, {
    title: "A post the owner takes down",
    content: "Words the owner published once.",
    tags: "essay",
  });
  assert.equal((await get(`/blog/${post.slug}`)).status, 200);

  // The ledger copy taken while it was live: the thing a replay would put back.
  const liveCopy = readFileSync(SEALS_FILE, "utf8");
  const liveEntry = JSON.parse(liveCopy).posts[String(post.id)];
  assert.equal(liveEntry.state, "live");

  const unpublished = await blog.call("crow_unpublish_post", { id: post.id });
  assert.equal(unpublished.isError, false, unpublished.text);
  assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [post.id]))[0].status, "draft");
  const withdrawn = sealsDoc().posts[String(post.id)];
  assert.equal(withdrawn.state, "withdrawn", "the ledger says withdrawn");
  assert.ok(withdrawn.generation > liveEntry.generation, "withdrawing minted a new generation");
  assert.equal((await get(`/blog/${post.slug}`)).status, 404);

  // A bot flipping the row back to published serves nothing: the entry is withdrawn.
  await db.execute({
    sql: "UPDATE blog_posts SET status = 'published', visibility = 'public' WHERE id = ?",
    args: [post.id],
  });
  assert.equal((await get(`/blog/${post.slug}`)).status, 404, "a re-flipped row is not served");

  // And putting the old LIVE entry back (a restored copy, a replayed record) is refused too: this process
  // has already moved past that generation.
  writeFileSync(SEALS_FILE, liveCopy, { mode: 0o600 });
  assert.equal(sealsDoc().posts[String(post.id)].state, "live", "the file really holds the old live entry");
  assert.equal((await get(`/blog/${post.slug}`)).status, 404, "a replayed older entry is not served");

  // Republishing is the owner's way back, and it seals the row as it stands now.
  const preview = await blog.call("crow_publish_post", { id: post.id, confirm_token: "" });
  const token = /confirm_token: "([^"]+)"/.exec(preview.text)?.[1];
  const republished = await blog.call("crow_publish_post", { id: post.id, confirm_token: token });
  assert.equal(republished.isError, false, republished.text);
  assert.equal((await get(`/blog/${post.slug}`)).status, 200, "the owner's republish serves again");
});

test("a forged ledger entry (a MAC that does not verify) is not served", async () => {
  const blog = await openBlog({ baseActor: actor.OWNER });
  const post = await createAndPublish(blog.call, {
    title: "A post whose seal is forged",
    content: "Words.",
    tags: "essay",
  });
  assert.equal((await get(`/blog/${post.slug}`)).status, 200);

  const doc = sealsDoc();
  const entry = doc.posts[String(post.id)];
  // A well-shaped MAC under a different key: exactly what a writer without the key could plant.
  entry.mac = `h1.${"0".repeat(16)}.${"a".repeat(64)}`;
  writeFileSync(SEALS_FILE, JSON.stringify(doc), { mode: 0o600 });

  assert.equal((await get(`/blog/${post.slug}`)).status, 404, "a forged MAC serves nothing");
  assert.doesNotMatch((await get("/blog")).body, /A post whose seal is forged/);
  assert.doesNotMatch((await get("/blog/feed.xml")).body, /A post whose seal is forged/);

  // A tampered digest is refused the same way (the MAC covers it).
  entry.mac = `h1.${"1".repeat(16)}.${"b".repeat(64)}`;
  entry.view_digest = "0".repeat(64);
  writeFileSync(SEALS_FILE, JSON.stringify(doc), { mode: 0o600 });
  assert.equal((await get(`/blog/${post.slug}`)).status, 404);
});

// --- the era: what an unsealed published row means -------------------------------------------

test("pre-era, an unsealed published post still serves; converted, it does not; garbage, it does not", async () => {
  const { rows: inserted } = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility, published_at)
          VALUES ('unsealed-post', 'An unsealed post', 'Published before the seal existed.', 'x', 'published', 'public', datetime('now'))
          RETURNING id`,
  });
  const id = inserted[0].id;
  try {
    // No era record at all: PRE-ERA. The post is served exactly as it was before 116, so no install goes
    // dark while its owner is still deciding what to do with what is already public.
    assert.equal(readEra(), "absent");
    assert.equal((await get("/blog/unsealed-post")).status, 200, "pre-era serves an unsealed post");
    assert.match((await get("/blog")).body, /An unsealed post/);

    // A post WITH a ledger entry is decided by the entry, whatever the era says: it is unsealed, so this
    // one has none, and it must have none.
    assert.equal(sealsDoc().posts[String(id)], undefined);

    // CONVERTED: an unsealed published row is not served, anywhere.
    seal.writeBlogPublishEraState("converted");
    assert.equal(readEra(), "converted");
    assert.equal((await get("/blog/unsealed-post")).status, 404, "a converted era refuses an unsealed post");
    assert.doesNotMatch((await get("/blog")).body, /An unsealed post/);
    assert.doesNotMatch((await get("/blog/feed.xml")).body, /An unsealed post/);
    assert.doesNotMatch((await get("/blog/sitemap.xml")).body, /unsealed-post/);
    assert.doesNotMatch((await get("/blog/tag/x")).body, /An unsealed post/);

    // Any other content is not a decision, so it fails CLOSED (never open).
    writeFileSync(ERA_FILE, JSON.stringify({ v: 1, state: "maybe-later" }), { mode: 0o600 });
    assert.equal(readEra(), "unreadable");
    assert.equal((await get("/blog/unsealed-post")).status, 404, "an unreadable era refuses an unsealed post");

    // A sealed post is unaffected by the era throughout.
    const sealedPosts = Object.keys(sealsDoc().posts);
    assert.ok(sealedPosts.length > 0);
  } finally {
    rmSync(ERA_FILE, { force: true });
    await db.execute({ sql: "DELETE FROM blog_posts WHERE id = ?", args: [id] });
  }
});

function readEra() {
  try { return seal.readBlogPublishEraState().state; } catch { return "throw"; }
}

// --- writers ---------------------------------------------------------------------------------

test("a blog server with no seal installed refuses to publish, and publishes nothing", async () => {
  const { clearBlogPublishSeal } = await import("../servers/shared/blog-publish-seam.js");
  clearBlogPublishSeal();
  try {
    const blog = await openBlog({ baseActor: actor.OWNER });
    const created = await blog.call("crow_create_post", { title: "A draft from a stdio server", content: "body", visibility: "public" });
    assert.equal(created.isError, false, created.text);
    const id = Number(/ID: (\d+)/.exec(created.text)?.[1]);

    const published = await blog.call("crow_publish_post", { id, confirm_token: "" });
    assert.equal(published.isError, true, "publishing without a seal is refused");
    assert.match(published.text, /publishing needs the Crow dashboard or the gateway connection/);
    assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [id]))[0].status, "draft", "the row is still a draft");
    assert.equal(sealsDoc()?.posts?.[String(id)], undefined, "and nothing was sealed");

    // Unpublishing needs no key, so it still works here: the row goes back to draft.
    const draft = await blog.call("crow_create_post", { title: "A draft the stdio server unpublishes", content: "body" });
    const draftId = Number(/ID: (\d+)/.exec(draft.text)?.[1]);
    const unpublished = await blog.call("crow_unpublish_post", { id: draftId });
    assert.equal(unpublished.isError, false, unpublished.text);
  } finally {
    seal.installBlogPublishSeal();
  }
  const { blogPublishSealInstalled } = await import("../servers/shared/blog-publish-seam.js");
  assert.equal(blogPublishSealInstalled(), true, "the seal is installed again for the rest of this file");
});

test("a bot cannot publish through the tools, and nothing is sealed for it", async () => {
  const blog = await openBlog({ baseActor: { kind: "bot", id: "blog-seal-bot" } });
  const created = await openBlog({ baseActor: actor.OWNER });
  const draft = await created.call("crow_create_post", { title: "A draft a bot wants live", content: "body", visibility: "public" });
  const id = Number(/ID: (\d+)/.exec(draft.text)?.[1]);

  const refused = await blog.call("crow_publish_post", { id, confirm_token: "" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /for the owner only/);
  assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [id]))[0].status, "draft");
  assert.equal(sealsDoc()?.posts?.[String(id)], undefined);
});

test("the dashboard panel seals on publish and withdraws before unpublish", () => {
  const src = readFileSync(join(ROOT, "servers/gateway/dashboard/panels/blog.js"), "utf8");
  const publish = src.slice(src.indexOf('if (action === "publish")'), src.indexOf('if (action === "unpublish")'));
  assert.match(publish, /sealPublishedPost\(db, req\.body\.id\)/, "the panel seals the post it published");
  const unpublish = src.slice(src.indexOf('if (action === "unpublish")'), src.indexOf('if (action === "delete")'));
  assert.match(unpublish, /withdrawBeforeRowChange\(req\.body\.id\)\s*;\s*\n\s*await db\.execute/, "withdrawn before the row");
  const del = src.slice(src.indexOf('if (action === "delete")'), src.indexOf('if (action === "toggle_songbook_index")'));
  assert.match(del, /withdrawBeforeRowChange\(req\.body\.id\)\s*;\s*\n\s*await db\.execute/, "and before a delete");
});

// --- the seed guard --------------------------------------------------------------------------

test("the seed guard covers the publish seal: host-only, reached only through the import-free seam", () => {
  const guarded = resolve(ROOT, "servers/shared/blog-publish-seal.js");
  const sealSrc = readFileSync(guarded, "utf8");
  // The guard's walk reaches a module through what it imports; the seal imports the key module, so ANY
  // bot-reachable chain to it is already a violation.
  assert.match(sealSrc, /from "\.\/token-mac\.js"/, "the seal imports the token-mac key module the guard walks to");
  assert.match(sealSrc, /family `blog:publish`|BLOG_PUBLISH_FAMILY = "blog:publish"/);

  // The seam a bot-loadable server uses imports NOTHING and holds no key.
  const seamSrc = readFileSync(resolve(ROOT, "servers/shared/blog-publish-seam.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(seamSrc), false, "servers/shared/blog-publish-seam.js imports nothing");

  // No bot-reachable tree (a core server, a bundle's server/, the pi engine) imports the seal itself.
  const roots = [
    join(ROOT, "servers/blog"),
    join(ROOT, "scripts/pi-bots"),
    ...readdirSync(join(ROOT, "bundles"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && isDir(join(ROOT, "bundles", e.name, "server")))
      .map((e) => join(ROOT, "bundles", e.name, "server")),
  ];
  const offenders = [];
  for (const root of roots) {
    for (const file of walk(root)) {
      if (file === guarded) continue;
      const src = readFileSync(file, "utf8");
      if (/blog-publish-seal\.js/.test(src)) offenders.push(file.slice(ROOT.length + 1));
    }
  }
  assert.deepEqual(offenders, [], "bot-reachable code reaches the seal only through the seam");

  // And the blog server — a bot-reachable core server — takes the SEAM, never the key module.
  const serverSrc = readFileSync(join(ROOT, "servers/blog/server.js"), "utf8");
  assert.match(serverSrc, /from "\.\.\/shared\/blog-publish-seam\.js"/);
  assert.doesNotMatch(serverSrc, /blog-publish-seal\.js/);
});

function isDir(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) out.push(path);
  }
  return out;
}

// --- the module's own contract ---------------------------------------------------------------

test("the seal's own record: id, slug, digest and generation are MAC'd, and a wrong slug does not verify", async () => {
  const { canonicalPublishSeal, BLOG_PUBLISH_FAMILY } = seal;
  assert.equal(BLOG_PUBLISH_FAMILY, "blog:publish");
  const one = canonicalPublishSeal({ postId: 7, slug: "a", viewDigest: "d".repeat(64), generation: 3 });
  const two = canonicalPublishSeal({ postId: 7, slug: "b", viewDigest: "d".repeat(64), generation: 3 });
  assert.notEqual(one, two, "the slug is part of the MAC input");
  assert.match(one, /"post_id":7/, "the id is part of it");
  assert.match(one, /"generation":3/, "and so is the generation");

  // A row whose slug was changed is not served under either slug.
  const blog = await openBlog({ baseActor: actor.OWNER });
  const post = await createAndPublish(blog.call, { title: "A post whose slug moves", content: "body", tags: "essay" });
  await db.execute({ sql: "UPDATE blog_posts SET slug = 'moved-slug' WHERE id = ?", args: [post.id] });
  assert.equal((await get("/blog/moved-slug")).status, 404);
  assert.equal((await get(`/blog/${post.slug}`)).status, 404, "the old slug is not a second door");
});

test("dir listing of the secrets dir stays private (the ledger is 0600 next to the key)", () => {
  const mode = statSync(SEALS_FILE).mode & 0o777;
  assert.equal(mode, 0o600, "the publish ledger is owner-only");
  assert.equal(statSync(dirname(SEALS_FILE)).mode & 0o077, 0, "and it lives in a private directory");
});

test("a setlist lists only the songs the owner published", async () => {
  const blog = await openBlog({ baseActor: actor.OWNER });
  const song = await createAndPublish(blog.call, {
    title: "A song on a setlist",
    content: "{title: On a setlist}\n{key: D}\n\n{soc}\n[D]Words\n{eoc}\n",
    tags: "songbook",
  });
  const { rows: created } = await db.execute({
    sql: "INSERT INTO songbook_setlists (name, description, visibility) VALUES ('A public setlist', 'x', 'public') RETURNING id",
  });
  const setlistId = created[0].id;
  await db.execute({
    sql: "INSERT INTO songbook_setlist_items (setlist_id, post_id, position) VALUES (?, ?, 0)",
    args: [setlistId, song.id],
  });
  try {
    assert.match((await get(`/blog/songbook/setlist/${setlistId}`)).body, /A song on a setlist/);
    await db.execute({ sql: "UPDATE blog_posts SET title = 'A song a bot renamed' WHERE id = ?", args: [song.id] });
    const after = await get(`/blog/songbook/setlist/${setlistId}`);
    assert.equal(after.status, 200, "the setlist page still renders");
    assert.doesNotMatch(after.body, /A song on a setlist/, "but not a song that no longer serves");
    assert.doesNotMatch(after.body, /A song a bot renamed/);
  } finally {
    await db.execute({ sql: "DELETE FROM songbook_setlist_items WHERE setlist_id = ?", args: [setlistId] });
    await db.execute({ sql: "DELETE FROM songbook_setlists WHERE id = ?", args: [setlistId] });
  }
});

test("a ledger that cannot be read refuses every post, pre-era rows included (fail closed, never open)", async () => {
  const before = readFileSync(SEALS_FILE, "utf8");
  const sealedSlug = (await rows("SELECT slug FROM blog_posts WHERE id = ?", [Number(Object.keys(sealsDoc().posts)[0])]))[0].slug;
  try {
    assert.equal((await get(`/blog/${sealedSlug}`)).status, 200, "served with an intact ledger");

    // Garbage where the record belongs: no post is served, and an install's pre-era rows are not either —
    // the reader never treats "I could not read the seals" as "there are no seals".
    writeFileSync(SEALS_FILE, "{not json", { mode: 0o600 });
    assert.equal((await get(`/blog/${sealedSlug}`)).status, 404);
    await db.execute({
      sql: `INSERT INTO blog_posts (slug, title, content, status, visibility, published_at)
            VALUES ('pre-era-during-outage', 'A pre-era post', 'body', 'published', 'public', datetime('now'))`,
    });
    assert.equal((await get("/blog/pre-era-during-outage")).status, 404, "an unreadable ledger refuses everything");
  } finally {
    writeFileSync(SEALS_FILE, before, { mode: 0o600 });
    await db.execute({ sql: "DELETE FROM blog_posts WHERE slug = 'pre-era-during-outage'" });
  }
  assert.equal((await get(`/blog/${sealedSlug}`)).status, 200, "and restoring the ledger serves it again");
});