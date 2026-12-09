/**
 * The Podcast bundle's publish path goes through the blog PUBLISH seal (116 R2).
 *
 * The panel used to write `blog_posts.status` directly, which the public podcast feed and the blog
 * pages serve. Since 116, the public site serves a post only while the OWNER's publish seal verifies
 * against the row — so a panel that published without sealing would leave an episode that the
 * dashboard calls "published" and the feed refuses. This file pins the three things that fix it:
 *
 *   - publish SEALS after the row write, and UNDOES the publish (back to draft) when the seal cannot
 *     be written — "published" and "sealed" are one state;
 *   - unpublish writes `withdrawn` in the ledger FIRST, so a crash in between leaves the episode
 *     unserved rather than live-but-changed;
 *   - delete withdraws before it deletes (no live entry outlives its row).
 *
 * The panel runs inside the gateway process and reaches the seal through the import-free seam, loaded
 * from the app root — never the key-holding module.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "podcast-publish-seal-"));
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

const SECRETS = join(CROW_HOME, "secrets");
const SEALS_FILE = join(SECRETS, "blog-publish-seals.json");

let db = null;
let panel = null;
let seal = null;
let server = null;
let base = "";

const rows = async (sql, args = []) => (await db.execute({ sql, args })).rows;
const sealsDoc = () => { try { return JSON.parse(readFileSync(SEALS_FILE, "utf8")); } catch { return null; } };

/** One panel POST: capture the redirect the panel sends. */
async function post(action, body) {
  let redirect = null;
  const res = {
    redirectAfterPost(url) { redirect = url; },
    status() { return res; },
    send() { return res; },
    type() { return res; },
  };
  await panel.handler(
    { method: "POST", body: { action, ...body }, query: {}, headers: {} },
    res,
    { db, lang: "en", appRoot: ROOT, layout: ({ content }) => content },
  );
  return redirect;
}

async function addEpisode(title, slug) {
  const id = Number((await db.execute({
    sql: "INSERT INTO blog_posts (slug, title, content, visibility, tags) VALUES (?, ?, ?, 'public', 'podcast') RETURNING id",
    args: [slug, title, `**Audio:** https://example.com/${slug}.mp3\n**Duration:** 12:34\n\nShow notes.`],
  })).rows[0].id);
  return id;
}

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: ROOT });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(join(DATA, "crow.db"));
  const { ensureKey } = await import("../servers/shared/token-mac.js");
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  seal = await import("../servers/shared/blog-publish-seal.js");
  panel = (await import("../bundles/podcast/panels/podcast.js")).default;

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

after(() => {
  try { server?.close(); } catch { /* gone */ }
  try { db?.close?.(); } catch { /* gone */ }
  rmSync(tmp, { recursive: true, force: true });
});

test("publish seals the episode, and the public podcast feed then carries it", async () => {
  const id = await addEpisode("A sealed episode", "a-sealed-episode");
  assert.equal(await post("publish", { id }), "/dashboard/podcast");

  const row = (await rows("SELECT status, published_at FROM blog_posts WHERE id = ?", [id]))[0];
  assert.equal(row.status, "published");
  assert.ok(row.published_at, "the publish stamped the date");

  const entry = sealsDoc()?.posts?.[String(id)];
  assert.ok(entry, "the panel sealed the episode");
  assert.equal(entry.state, "live");
  assert.equal(entry.slug, "a-sealed-episode");

  const feed = await (await fetch(`${base}/blog/podcast.xml`)).text();
  assert.match(feed, /A sealed episode/, "the public feed serves it");
  assert.equal((await fetch(`${base}/blog/a-sealed-episode`, { redirect: "manual" })).status, 200);
});

test("unpublish writes withdrawn first, and the feed drops it", async () => {
  const id = (await rows("SELECT id FROM blog_posts WHERE slug = 'a-sealed-episode'"))[0].id;
  const liveGeneration = sealsDoc().posts[String(id)].generation;
  assert.equal(await post("unpublish", { id }), "/dashboard/podcast");

  const entry = sealsDoc().posts[String(id)];
  assert.equal(entry.state, "withdrawn", "the ledger says withdrawn");
  assert.ok(entry.generation > liveGeneration, "withdrawing minted a new generation");
  assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [id]))[0].status, "draft");
  assert.doesNotMatch(await (await fetch(`${base}/blog/podcast.xml`)).text(), /A sealed episode/);
});

test("a publish the seal cannot write is UNDONE: the episode goes back to draft", async () => {
  const id = await addEpisode("An unsealable episode", "an-unsealable-episode");
  // The ledger is unreadable: the seal refuses to write over it (fail closed), as on a damaged install.
  const intact = sealsDoc();
  writeFileSync(SEALS_FILE, "{ not json", { mode: 0o600 });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  try {
    assert.equal(await post("publish", { id }), "/dashboard/podcast");
  } finally {
    console.warn = origWarn;
  }
  const row = (await rows("SELECT status, published_at FROM blog_posts WHERE id = ?", [id]))[0];
  assert.equal(row.status, "draft", "the publish was undone");
  assert.equal(row.published_at, null, "and no publish date is left behind");
  assert.ok(warns.some((l) => /\[podcast\] .*could not be written/.test(l)), warns.join(" | "));

  writeFileSync(SEALS_FILE, JSON.stringify(intact), { mode: 0o600 });
  assert.equal((await fetch(`${base}/blog/an-unsealable-episode`, { redirect: "manual" })).status, 404);
});

test("a process with no seal installed does not publish either", async () => {
  const id = await addEpisode("An episode from a seal-less process", "a-seal-less-episode");
  const { clearBlogPublishSeal } = await import("../servers/shared/blog-publish-seam.js");
  clearBlogPublishSeal();
  try {
    assert.equal(await post("publish", { id }), "/dashboard/podcast");
  } finally {
    seal.installBlogPublishSeal();
  }
  assert.equal((await rows("SELECT status FROM blog_posts WHERE id = ?", [id]))[0].status, "draft");
  assert.equal(sealsDoc()?.posts?.[String(id)], undefined, "nothing was sealed");
});

test("delete withdraws before it deletes, so no live entry outlives its row", async () => {
  const id = await addEpisode("An episode to delete", "an-episode-to-delete");
  assert.equal(await post("publish", { id }), "/dashboard/podcast");
  assert.equal(sealsDoc().posts[String(id)].state, "live");

  assert.equal(await post("delete", { id }), "/dashboard/podcast");
  assert.equal(sealsDoc().posts[String(id)].state, "withdrawn", "withdrawn first");
  assert.equal((await rows("SELECT id FROM blog_posts WHERE id = ?", [id])).length, 0, "then deleted");
});