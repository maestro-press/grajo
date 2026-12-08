/**
 * A public setlist serves only public setlists, and only public songs.
 *
 * `/blog/songbook/setlist/:id` is a Funnel-public page, and both tables it reads
 * are bot-writable (`songbook_setlists`, `songbook_setlist_items`, `blog_posts` —
 * crow.db is bound read-write into every contained bot). Two rules:
 *
 *   1. the SETLIST must say, exactly, that it is public. The old check refused
 *      only the string `private`, so `peers` (which must never be public), an
 *      unknown value and a NULL all fell through and were served;
 *   2. the SONGS it lists must be published AND public. The old query filtered on
 *      `status = 'published'` alone, so a setlist naming a private or unlisted
 *      song published that song's title, slug and key on the public page.
 *
 * Unknown values fail closed on both sides: a post whose visibility a bot set to
 * something the code does not know is treated like a private one.
 *
 * Scratch CROW_HOME/data dir and a real crow.db from scripts/init-db.js.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";

const dir = mkdtempSync(join(tmpdir(), "songbook-setlist-visibility-"));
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

const SONG = "{title: %T%}\n{key: C}\n\n[C]Row, row, row the boat\n";

let db = null;
let server = null;
let base = null;
const ids = { posts: {}, setlists: {} };

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);

  // One song per visibility value a published post can carry (`blog_posts`
  // CHECKs the enum), plus a draft. A bot can also write the SETLIST tables
  // freely, so the setlists below carry values outside this enum too.
  const posts = {
    public: { title: "Public Song", visibility: "public", status: "published" },
    private: { title: "Private Song", visibility: "private", status: "published" },
    peers: { title: "Peers Song", visibility: "peers", status: "published" },
    draft: { title: "Draft Song", visibility: "public", status: "draft" },
  };
  for (const [key, p] of Object.entries(posts)) {
    const { rows } = await db.execute({
      sql: `INSERT INTO blog_posts (slug, title, content, excerpt, tags, status, visibility, published_at)
            VALUES (?, ?, ?, '', 'songbook', ?, ?, datetime('now')) RETURNING id`,
      args: [`song-${key}`, p.title, SONG.replace("%T%", p.title), p.status, p.visibility],
    });
    ids.posts[key] = Number(rows[0].id);
  }

  const setlists = {
    public: "public",
    private: "private",
    peers: "peers",
    unknown: "unlisted",
    empty: "",
    null: null,
  };
  for (const [key, visibility] of Object.entries(setlists)) {
    const { rows } = await db.execute({
      sql: "INSERT INTO songbook_setlists (name, description, visibility) VALUES (?, ?, ?) RETURNING id",
      args: [`Setlist ${key}`, `A setlist whose visibility is ${JSON.stringify(visibility)}`, visibility],
    });
    ids.setlists[key] = Number(rows[0].id);
  }

  // Every song goes on the PUBLIC setlist, in one order.
  let position = 0;
  for (const postId of Object.values(ids.posts)) {
    await db.execute({
      sql: "INSERT INTO songbook_setlist_items (setlist_id, post_id, position) VALUES (?, ?, ?)",
      args: [ids.setlists.public, postId, position++],
    });
  }
  // The peers setlist names the public song too, so its refusal is about the setlist.
  await db.execute({
    sql: "INSERT INTO songbook_setlist_items (setlist_id, post_id, position) VALUES (?, ?, 0)",
    args: [ids.setlists.peers, ids.posts.public],
  });

  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const app = express();
  app.use(songbookRouter());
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

test("a public setlist is served, and shows its published public songs", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.public}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /Public Song/, "the public song is listed");
});

test("a public setlist does NOT show a published PRIVATE song", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.public}`);
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("Private Song"), false, "a private song's title must not reach the public page");
  assert.equal(r.text.includes("song-private"), false, "nor its slug");
});

test("a public setlist does NOT show a published UNLISTED (`peers`) song", async () => {
  // `peers` is the published-but-not-public state in this schema: link-only for
  // paired instances, never for the Funnel. A setlist naming one must not
  // publish its title or slug.
  const r = await get(`/blog/songbook/setlist/${ids.setlists.public}`);
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("Peers Song"), false);
  assert.equal(r.text.includes("song-peers"), false);
});

test("a public setlist does NOT show a draft song", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.public}`);
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("Draft Song"), false);
});

test("a private setlist is 404", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.private}`);
  assert.equal(r.status, 404);
});

test("a `peers` setlist is 404 on the public page", async () => {
  // It used to be served: the old check refused only the string "private".
  const r = await get(`/blog/songbook/setlist/${ids.setlists.peers}`);
  assert.equal(r.status, 404);
  assert.equal(r.text.includes("Public Song"), false, "not even a public song leaks through a non-public setlist");
});

test("a setlist with an UNKNOWN visibility value is 404", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.unknown}`);
  assert.equal(r.status, 404);
});

test("a setlist with an EMPTY visibility value is 404", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.empty}`);
  assert.equal(r.status, 404);
});

test("a setlist with a NULL visibility value is 404", async () => {
  const r = await get(`/blog/songbook/setlist/${ids.setlists.null}`);
  assert.equal(r.status, 404);
});

test("a missing or non-numeric setlist id is 404", async () => {
  assert.equal((await get("/blog/songbook/setlist/999999")).status, 404);
  assert.equal((await get("/blog/songbook/setlist/not-a-number")).status, 404);
});