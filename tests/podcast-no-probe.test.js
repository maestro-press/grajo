/**
 * A public feed request makes no request of its own.
 *
 * The enclosure of a podcast episode is the post's own `**Audio:**` line, and
 * every contained bot has `crow.db` bound read-write, so that value is
 * bot-written. `/blog/podcast.xml` is on Tailscale Funnel, so a server-side
 * HEAD to that value let a post name an address — a sibling service on
 * loopback, a link-local metadata endpoint — and read the answered
 * Content-Length back off the public feed.
 *
 * `generatePodcastFeed` therefore contacts nothing at all: the enclosure's
 * `length` comes from an optional `**Size:** <bytes>` line in the post, and is
 * `0` when the post carries none (what a failed probe used to print).
 *
 * No database: the feed is generated directly, and the only server here is a
 * throwaway loopback one that counts the requests it is sent.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generatePodcastFeed, parsePodcastMeta } from "../servers/blog/podcast-rss.js";

/** Every request the throwaway server saw, in arrival order. */
const hits = [];
let probeServer = null;
let probeBase = null;

await new Promise((resolve) => {
  probeServer = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-length": "987654", "content-type": "audio/mpeg" });
    res.end();
  });
  probeServer.listen(0, "127.0.0.1", resolve);
});
probeBase = `http://127.0.0.1:${probeServer.address().port}`;

after(() => {
  try { probeServer?.close(); } catch { /* gone */ }
});

function episodePost(content) {
  return {
    slug: "episode-one",
    title: "Episode one",
    excerpt: "Episode one.",
    content,
    author: "alex",
    published_at: "2026-10-17",
    tags: "podcast",
    cover_image_key: null,
  };
}

async function feed(content) {
  const xml = await generatePodcastFeed([episodePost(content)], {
    title: "A show",
    tagline: "A tagline",
    author: "alex",
    siteUrl: "https://blog.example.invalid",
  });
  // A probe would have completed before the feed resolved, but give a
  // fire-and-forget one a turn to land before the count is read.
  await new Promise((r) => setTimeout(r, 50));
  return xml;
}

/** The `<enclosure …>` line, or "" when the feed prints none. */
const enclosureOf = (xml) => (xml.match(/^ *<enclosure [^>]*\/>$/m) || [""])[0];

// --- no request is made ----------------------------------------------------------------

test("the feed contacts no address a post names as its audio", async () => {
  const targets = [
    `${probeBase}/episode-one.mp3`,
    `http://127.0.0.1:${probeServer.address().port}/loopback.mp3`,
    "http://169.254.169.254/latest/meta-data/",
    `http://localhost:${probeServer.address().port}/localhost.mp3`,
  ];
  for (const url of targets) {
    hits.length = 0;
    const xml = await feed(`**Audio:** ${url}\n**Duration:** 10:00\n\nShow notes.\n`);
    assert.deepEqual(hits, [], `${url} must not be contacted`);
    assert.match(enclosureOf(xml), /length="0"/, `${url} must print length="0"`);
    assert.equal(xml.includes(`url="${url}"`), true, `${url} is still printed`);
  }
  assert.deepEqual(hits, [], "no request was made by any feed generated above");
});

test("the size the feed prints is never the one an address would answer", async () => {
  hits.length = 0;
  const xml = await feed(`**Audio:** ${probeBase}/episode-one.mp3\n\nShow notes.\n`);
  assert.deepEqual(hits, []);
  assert.equal(xml.includes("987654"), false, "the server's Content-Length appears nowhere in the feed");
});

test("parsePodcastMeta returns the size as a number, or null", () => {
  assert.equal(parsePodcastMeta("**Audio:** https://x.invalid/a.mp3\n**Size:** 1234\n").sizeBytes, 1234);
  assert.equal(parsePodcastMeta("**Audio:** https://x.invalid/a.mp3\n**Size:**    7   \n").sizeBytes, 7, "surrounding spaces are trimmed");
  for (const value of ["-5", "1,234", "12abc", "1234567890123456", "", "0x10"]) {
    assert.equal(parsePodcastMeta(`**Audio:** https://x.invalid/a.mp3\n**Size:** ${value}\n`).sizeBytes, null,
      `**Size:** ${JSON.stringify(value)} reads as absent`);
  }
  assert.equal(parsePodcastMeta("**Audio:** https://x.invalid/a.mp3\n").sizeBytes, null, "no line, no size");
  assert.equal(parsePodcastMeta(null).sizeBytes, null);
});

test("a Size line prints its own value, and nothing is contacted", async () => {
  hits.length = 0;
  const xml = await feed(`**Audio:** ${probeBase}/episode-one.mp3\n**Size:** 1234\n\nShow notes.\n`);
  assert.deepEqual(hits, []);
  assert.match(xml, new RegExp(`<enclosure url="${probeBase}/episode-one\\.mp3" type="audio/mpeg" length="1234"/>`));

  const big = await feed(`**Audio:** ${probeBase}/episode-one.mp3\n**Size:** 999999999999999\n\nShow notes.\n`);
  assert.match(enclosureOf(big), /length="999999999999999"/, "the largest accepted size is printed as it is");
});

test("a Size line is read case-insensitively, like the other lines", async () => {
  for (const key of ["size", "SIZE", "SiZe"]) {
    const xml = await feed(`**Audio:** https://cdn.example.invalid/a.mp3\n**${key}:** 4321\n\nShow notes.\n`);
    assert.match(enclosureOf(xml), /length="4321"/, `**${key}:** must be read`);
  }
});

test("an unusable Size line prints length=\"0\"", async () => {
  const bad = [
    "-5", // no sign
    "+5",
    "1,234", // no separators
    "1 234",
    "12abc",
    "12.5",
    "1234567890123456", // 16 digits is past the cap
    "", // nothing at all
    "   ",
    "1e9",
  ];
  for (const value of bad) {
    const xml = await feed(`**Audio:** https://cdn.example.invalid/a.mp3\n**Size:** ${value}\n\nShow notes.\n`);
    assert.match(enclosureOf(xml), /length="0"/, `**Size:** ${JSON.stringify(value)} must print length="0"`);
  }
});

test("the feed with a Size line still escapes the audio URL exactly as before", async () => {
  const url = "https://cdn.example.invalid/ep.mp3?a=1&b=2's";
  const xml = await feed(`**Audio:** ${url}\n**Size:** 1234\n\nShow notes.\n`);
  assert.equal(
    enclosureOf(xml),
    `      <enclosure url="https://cdn.example.invalid/ep.mp3?a=1&amp;b=2&apos;s" type="audio/mpeg" length="1234"/>`,
  );
});