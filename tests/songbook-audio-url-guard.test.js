/**
 * A recording a post names is printed only when it is an address, or a path on
 * this site.
 *
 * A song's `**Audio:**` line is post CONTENT, and every contained bot has
 * `crow.db` bound read-write, so the value is bot-written. The song page prints
 * it twice — as `<audio src>` and as an `<a href … download>` — and the podcast
 * feed prints the same line as an `<enclosure url>`; all three are public
 * (`/blog*` is on Tailscale Funnel) and escaped only, which does nothing about a
 * `javascript:`, `data:` or scheme-relative target.
 *
 * So the value is judged before it is printed (`safePublicUrlOrPath`, the same
 * guards module the podcast settings use): an `http:`/`https:` URL, or a path on
 * this site (`/blog/media/…`, which is what a stored key becomes), is printed
 * and anything else prints NOTHING — no element and no link. A feed is read off
 * this origin, where a relative path is not a target either, so the podcast feed
 * prints an absolute `http:`/`https:` enclosure only.
 *
 * No database and no network: the renderers are called directly, and the one
 * feed case that probes a size points at a throwaway HEAD server on loopback.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { renderSongPage } from "../servers/blog/songbook-renderer.js";
import { generatePodcastFeed } from "../servers/blog/podcast-rss.js";
import { safePublicUrlOrPath } from "../servers/blog/public-setting-values.js";

const CHORDPRO = "{title: Ramona}\n{key: C}\n\n{soc}\n[C]Ramona, [G]come closer\n{eoc}\n";

/** The marker every refused value carries, so a leak is visible wherever it lands. */
const MARK = "AUDIO_MARKER";

/**
 * Values that are not an address and not a path on this site. Each one names
 * `MARK` (or carries a `javascript:`/`data:` payload) so the page can be checked
 * for the bytes themselves, not just for a missing element.
 */
const HOSTILE_AUDIO = [
  `javascript:alert('${MARK}')`,
  // a tab inside the scheme: the same URL to a browser, not one to this parser
  `JaVa\tscript:alert('${MARK}')`,
  `java\tscript:alert('${MARK}')`,
  `javascript\t:alert('${MARK}')`,
  `data:audio/mpeg;base64,QVVESU9fTUFSS0VS`,
  `data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==`,
  `//evil.example/${MARK}.mp3`,
  `\\\\evil.example/${MARK}.mp3`,
  `/\\evil.example/${MARK}.mp3`,
  `file:///tmp/${MARK}.mp3`,
  `${MARK}`,
  `/blog/media/${MARK}.mp3 with a space`,
  `/blog/media/${MARK}.mp3" onload="alert(1)`,
  `  ${MARK}  `,
];

/** Values the song page must still print exactly. */
const GOOD_AUDIO = [
  "https://cdn.example.invalid/a.mp3",
  "http://example.invalid/a.mp3?v=2#t",
  "/blog/media/songs/a.mp3",
];

let headServer = null;
let headBase = null;

before(async () => {
  // A local HEAD endpoint so the podcast feed's size probe is deterministic and
  // never leaves the box.
  headServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-length": "1234", "content-type": "audio/mpeg" });
    res.end();
  });
  await new Promise((r) => headServer.listen(0, "127.0.0.1", r));
  headBase = `http://127.0.0.1:${headServer.address().port}`;
});

after(() => {
  try { headServer?.close(); } catch { /* gone */ }
});

function songPost(audioLine) {
  return {
    id: 1,
    slug: "ramona",
    title: "Ramona",
    content: `${audioLine}\n${CHORDPRO}`,
    author: "alex",
    tags: "songbook",
    cover_image_key: null,
    published_at: "2026-10-17",
  };
}

const songPage = (audioLine) => renderSongPage(songPost(audioLine));

/** True when the page carries the audio player or the download link at all. */
function hasPlayer(html) {
  return /<audio controls/.test(html) || /download class="download-link"/.test(html);
}

function podcastPost(audioLine) {
  return {
    slug: "episode-one",
    title: "Episode one",
    excerpt: "Episode one.",
    content: `${audioLine}\n**Duration:** 10:00\n\nShow notes.\n`,
    author: "alex",
    published_at: "2026-10-17",
    tags: "podcast",
    cover_image_key: null,
  };
}

const feed = (audioLine) => generatePodcastFeed([podcastPost(audioLine)], {
  title: "A show",
  tagline: "A tagline",
  author: "alex",
  siteUrl: "https://blog.example.invalid",
});

// --- the guard itself ----------------------------------------------------------------------

test("safePublicUrlOrPath: an http(s) URL and a path on this site are kept, nothing else", () => {
  assert.equal(safePublicUrlOrPath("https://cdn.example.invalid/a.mp3"), "https://cdn.example.invalid/a.mp3");
  assert.equal(safePublicUrlOrPath("http://example.invalid/a.mp3?v=2#t"), "http://example.invalid/a.mp3?v=2#t");
  assert.equal(safePublicUrlOrPath(" /blog/media/songs/a.mp3 "), "/blog/media/songs/a.mp3", "outer whitespace is trimmed");
  assert.equal(safePublicUrlOrPath("/blog/media/songs/a.mp3?v=1#t"), "/blog/media/songs/a.mp3?v=1#t");

  for (const value of HOSTILE_AUDIO) {
    assert.equal(safePublicUrlOrPath(value), "", `${JSON.stringify(value)} must be omitted`);
  }
  // A second `/` is another origin, and a backslash is a `/` to a browser.
  for (const value of ["//evil.example/a.mp3", "/\\evil.example/a.mp3", "\\\\evil.example/a.mp3", "/a\\b.mp3"]) {
    assert.equal(safePublicUrlOrPath(value), "", `${value} must be omitted`);
  }
  for (const value of [null, undefined, 7, {}, []]) assert.equal(safePublicUrlOrPath(value), "");
});

// --- the song page -------------------------------------------------------------------------

test("the song page prints no player and no download link for a value that is not a target", () => {
  for (const value of HOSTILE_AUDIO) {
    const html = songPage(`**Audio:** ${value}`);
    assert.equal(hasPlayer(html), false, `${JSON.stringify(value)} must print no player and no link`);
    assert.equal(html.includes(MARK), false, `${JSON.stringify(value)} must appear nowhere in the page`);
    assert.equal(/javascript:/i.test(html), false, `${JSON.stringify(value)} must not reach the page`);
    assert.equal(/<audio/i.test(html), false, `${JSON.stringify(value)} must print no audio element`);
  }
});

test("the song page still renders the rest of a song whose recording is refused", () => {
  const html = songPage(`**Audio:** javascript:alert('${MARK}')`);
  assert.equal(hasPlayer(html), false);
  assert.match(html, /Ramona/, "the song itself still renders");
  assert.match(html, /class="chart-line lyrics-row"/, "the chord chart still renders");
});

test("the song page prints an address and a path on this site exactly", () => {
  for (const value of GOOD_AUDIO) {
    const html = songPage(`**Audio:** ${value}`);
    assert.equal(html.includes(`<audio controls preload="metadata" src="${value}"></audio>`), true,
      `${value} must print the player`);
    assert.equal(html.includes(`<a href="${value}" download`), true, `${value} must print the download link`);
  }
});

test("a stored key still becomes the same-origin path it always was", () => {
  const html = songPage("**Audio:** storage:songs/ramona.mp3");
  assert.equal(html.includes('src="/blog/media/songs/ramona.mp3"'), true, "a storage: key is served from /blog/media");
  assert.equal(html.includes('href="/blog/media/songs/ramona.mp3" download'), true);
});

test("a stored key that carries a quote or a space prints no player", () => {
  // The key becomes a path on this site, so a character a path cannot carry is
  // refused there (it would end the attribute, or not be a path at all).
  for (const key of ['storage:songs/a" onload="x.mp3', "storage:songs/a b.mp3", "storage:songs/a\\b.mp3"]) {
    const html = songPage(`**Audio:** ${key}`);
    assert.equal(hasPlayer(html), false, `${key} must print no player and no link`);
  }
  // A path with a colon in it is still a path: the leading `/` is what decides.
  const colon = songPage("**Audio:** storage:songs/a:b.mp3");
  assert.equal(colon.includes('src="/blog/media/songs/a:b.mp3"'), true, "a colon after the slash is still a path");
});

// --- the podcast feed ----------------------------------------------------------------------

test("the podcast feed prints no enclosure for a value that is not an address", async () => {
  for (const value of HOSTILE_AUDIO) {
    const xml = await feed(`**Audio:** ${value}`);
    assert.equal(xml.includes("<enclosure"), false, `${JSON.stringify(value)} must print no enclosure`);
    assert.equal(xml.includes(MARK), false, `${JSON.stringify(value)} must appear nowhere in the feed`);
    assert.equal(/javascript:/i.test(xml), false, `${JSON.stringify(value)} must not reach the feed`);
  }
});

test("the podcast feed still prints an address, with its type and size", async () => {
  const url = `${headBase}/episode-one.mp3`;
  const xml = await feed(`**Audio:** ${url}`);
  assert.match(xml, new RegExp(`<enclosure url="${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" type="audio/mpeg" length="1234"/>`));
});

test("the podcast feed prints no enclosure for a path on this site (a feed is read off it)", async () => {
  for (const value of ["/blog/media/songs/a.mp3", "storage:songs/a.mp3"]) {
    const xml = await feed(`**Audio:** ${value}`);
    assert.equal(xml.includes("<enclosure"), false, `${value} must print no enclosure`);
  }
});