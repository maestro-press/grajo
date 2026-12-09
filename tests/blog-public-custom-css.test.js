/**
 * The public blog never prints a bot-written setting as markup.
 *
 * Every contained bot has `crow.db` bound read-write, so any `dashboard_settings`
 * row can be written by code that bypasses the owner-only blog tools — and the
 * public `/blog*` pages are on Tailscale Funnel and share an origin with the
 * owner's dashboard, whose CSP allows inline script. The blog's custom CSS is
 * printed INSIDE a `<style>` element, so a raw `</style><script>` in that value
 * would be a script on the owner's origin (the dashboard's own draft preview
 * prints the same value).
 *
 * What this file proves:
 *   (a) `safeBlogCss` — the one gate every print site uses — refuses the
 *       breakout shapes (any `<`, a CSS escape that decodes to one, `@import`,
 *       `expression(`, `javascript:`, `behavior:`, `-moz-binding`, a remote or
 *       protocol-relative `url(`, an SVG data URL, over 64 KiB) and keeps an
 *       ordinary theme byte-for-byte;
 *   (a2) a backslash is refused everywhere except inside the quoted value of a
 *       `content:` declaration — the one place CSS needs an escape — because a
 *       backslash is text this scan reads one way and a browser reads another;
 *   (b) a refused value leaves the REST of the page intact: the header, the
 *       title and the post list still render, and the refused bytes appear
 *       nowhere in the response — including the inert payloads (`<!--`);
 *   (c) the value is refused on WRITE too — `crow_blog_customize_theme` writes
 *       nothing and answers with a plain line — while the owner can still save
 *       any CSS that the blog will render;
 *   (d) every other `blog_*` setting a public page prints (title, tagline,
 *       author, theme mode) is escaped, or allowlisted by comparison, on
 *       `/blog`, `/blog/:slug`, both feeds, the podcast feed and the songbook;
 *   (e) the two podcast settings a feed prints as a URL and an address are
 *       scheme/shape checked before they are printed: a `javascript:` or
 *       `data:` cover URL and a non-address owner email print nothing at all.
 *
 * Scratch CROW_HOME/data dir and a real crow.db from scripts/init-db.js; no
 * network (the podcast feed's audio probe only runs for a post that carries an
 * `**Audio:**` line, and these do not).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import express from "express";
import {
  safeBlogCss,
  blogCssRefusal,
  MAX_BLOG_CSS_BYTES,
} from "../servers/gateway/routes/blog-css.js";
import { safePublicUrl, safePublicEmail } from "../servers/blog/public-setting-values.js";

const dir = mkdtempSync(join(tmpdir(), "blog-public-custom-css-"));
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

/** The payload every page-level test looks for: it must never appear. */
const BREAKOUT = "</style><script>alert('pwned')</script>";

const HOSTILE_TITLE = "Herons <script>alert('title')</script>";
const HOSTILE_TAGLINE = `"><img src=x onerror=alert('tagline')>`;
const HOSTILE_AUTHOR = "</title><script>alert('author')</script>";

let db = null;
let server = null;
let base = null;
let openServers = [];

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(DB_FILE);

  // The blog's own settings: hostile title/tagline/author, and the payload in
  // the custom CSS — exactly what a contained bot can write straight into
  // crow.db without going through any tool.
  await setSetting("blog_title", HOSTILE_TITLE);
  await setSetting("blog_tagline", HOSTILE_TAGLINE);
  await setSetting("blog_author", HOSTILE_AUTHOR);
  await setSetting("blog_custom_css", `body{background:#111}${BREAKOUT}`);

  await post("heron-post", {
    title: "A heron post",
    excerpt: "Herons stand in the shallows.",
    tags: "birds",
  });
  await post("podcast-episode", {
    title: "An episode",
    excerpt: "Episode one.",
    tags: "podcast",
  });
  await post("song-one", {
    title: "Song One",
    content: "{title: Song One}\n{key: C}\n\n[C]Row, row\n",
    tags: "songbook",
  });

  const { default: blogPublicRouter } = await import("../servers/gateway/routes/blog-public.js");
  const { default: songbookRouter } = await import("../servers/gateway/routes/songbook.js");
  const app = express();
  app.use(express.json());
  // The gateway's own order: the songbook router mounts BEFORE the blog's
  // /blog/:slug catch-all (boot/feature-mounts.js).
  app.use(songbookRouter());
  app.use(blogPublicRouter());
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  for (const s of openServers) s?.close?.();
  try { server?.close(); } catch { /* gone */ }
  try { db?.close?.(); } catch { /* gone */ }
  rmSync(dir, { recursive: true, force: true });
});

// --- fixture helpers ------------------------------------------------------------------------

async function setSetting(key, value) {
  await db.execute({
    sql: `INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    args: [key, value],
  });
}

async function post(slug, { title, content = "Body.", excerpt = "", tags = null, visibility = "public", status = "published" }) {
  const { rows } = await db.execute({
    sql: `INSERT INTO blog_posts (slug, title, content, excerpt, tags, status, visibility, published_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now')) RETURNING id`,
    args: [slug, title, content, excerpt, tags, status, visibility],
  });
  return Number(rows[0].id);
}

async function get(path) {
  const r = await fetch(base + path);
  return { status: r.status, type: r.headers.get("content-type") || "", text: await r.text() };
}

// --- (a) the gate itself --------------------------------------------------------------------

test("safeBlogCss: an ordinary theme is kept byte-for-byte", () => {
  const css = "body { background: #111; }\n/* a heron */\nh1, h2 { font-family: 'Fraunces', serif; letter-spacing: -0.02em; }";
  assert.equal(safeBlogCss(css), css);
  assert.equal(blogCssRefusal(css), null);
});

test("safeBlogCss: a closing style tag is refused, whatever its spelling", () => {
  for (const css of [
    "</style><script>alert(1)</script>",
    "</STYLE ><script>alert(1)</script>",
    "< / style><script>alert(1)</script>",
    "body{}</style><script>alert(1)</script>",
    "@media screen { </sty",
    // The HTML parser knows nothing about CSS comments: a `<` inside one ends
    // the style element exactly as the uncommented spelling does.
    "/* </style><script>alert(1)</script> */",
    "body{} /* a comment */ </style><script>alert(1)</script>",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: a CSS escape that decodes to `<` is refused", () => {
  for (const css of [
    "\\3c/style\\3e",
    "\\3C/style\\3e",
    "\\00003c/style\\00003e",
    "body{}\\3c /style\\3e",
    "\\<script>",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

// --- (a2) the backslash rule ---------------------------------------------------------------

test("safeBlogCss: every backslash outside a quoted content: value is refused", () => {
  // The escape spellings of a `<` never even reach the decode: the backslash is
  // outside any string, so the value is refused as an escape.
  for (const css of [
    "\\00003C/style>",
    "\\3c",
    "\\3C/style\\3e",
    "\\<script>",
    // A second spelling cannot hide behind the first (`\5c 33c` is a literal
    // backslash then `33c` to a browser).
    "\\5c 33c/style",
    // a hex escape for an ordinary character, outside a string
    "body { width: \\31 00px; }",
    // an unquoted `content:` value
    "body::before { content: \\201C; }",
    // a backslash inside a comment is not inside a string
    "/* \\3c */ body { background: #111; }",
    // a quote that was not opened by `content:` is not a content string
    "body { font-family: '\\46 raunces', serif; }",
    // only the FIRST quoted value after `content:` is one
    'body::after { content: "a" "\\201C"; }',
    // a vendor-prefixed property is not `content:`
    'body { -webkit-content: "\\201C"; }',
    // an escape in a url() target
    "body { background: url(\\2f\\2f evil.example/x.png); }",
    // a safe content string does not license an escape anywhere else
    'body::before { content: "\\201C"; } body { background: url(\\2f x); }',
  ]) {
    assert.equal(blogCssRefusal(css), "backslash-escape", `${css} must be refused`);
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: an escape inside a quoted content: value is kept", () => {
  for (const css of [
    'body::before { content: "\\201C"; }',
    "body::before { content: '\\201C'; }",
    "body::before{content:\"\\2014\"}",
    'body::before { content: "a\\"b"; }',
    'h1 { color: #111 } body::after { content: "\\201C"; } body::before { content: "\\201D"; }',
    // a comment between the property and the string is still a content string,
    // and an apostrophe inside a comment is not a quote
    '/* it\'s a theme */ body::before { content /* note */ : "\\201C"; }',
  ]) {
    assert.equal(blogCssRefusal(css), null, `${css} must be kept`);
    assert.equal(safeBlogCss(css), css, `${css} must be kept`);
  }
});

// --- (a3) a comment marker inside a quoted string ------------------------------------------

/**
 * A browser reads a quoted string as TEXT: a slash-star pair inside one is not a
 * comment, so the `url(…)` that follows the string is a real request. This scan
 * used to strip `/* … *\/` wherever it found the pair, which hid that `url(` and
 * allowed a beacon. These values must be refused, never warned about.
 */
const COMMENT_IN_STRING = [
  'a{content:"/*"} b{background:url(https://evil.example/x.png)} c{content:"*/"}',
  '@font-face{font-family:x;src:url(https://evil.example/f.woff)} a{content:"/*"} c{content:"*/"}',
  'a{content:"/*"} @font-face{src:url(https://evil.example/f.woff)} c{content:"*/"}',
  'a{content:"/*"} b{background:url(//evil.example/x.png)} c{content:"*/"}',
  'a{content:"/*"} b{background:url(javascript:alert(1))} c{content:"*/"}',
  'a{content:\'/*\'} b{background:url(https://evil.example/x.png)} c{content:\'*/\'}',
  // the marker alone, with no remote target behind it, is refused too: the two
  // readings of the value disagree about where a comment is, and doubt is "no".
  'body::before { content: "/*"; }',
  'body::before { content: "*/"; }',
];

test("safeBlogCss: a slash-star inside a quoted string is not a comment", () => {
  for (const css of COMMENT_IN_STRING) {
    assert.equal(blogCssRefusal(css), "comment-in-string", `${css} must be refused`);
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: a real comment and a plain content string are still kept byte-for-byte", () => {
  const keep = [
    // A comment outside every string is still a comment: the theme renders.
    "body { background: #111; } /* a heron at dusk */ h1 { color: #eee; } /* end */",
    "/* leading note */ body { color: #111 }",
    'body::before { content: "a"; }',
    "body::before { content: ''; }",
    'body::before { content: "Say: hello / there"; }',
    'body { font-family: "Fraunces", serif; } /* a comment with a quote: it\'s fine */',
  ];
  for (const css of keep) {
    assert.equal(blogCssRefusal(css), null, `${css} must be kept`);
    assert.equal(safeBlogCss(css), css, `${css} must be kept byte-for-byte`);
  }
});

test("safeBlogCss: @import, expression(), javascript:, behavior: and -moz-binding are refused, case- and whitespace-insensitively", () => {
  for (const css of [
    "@import url(/blog/assets/x.css);",
    "@IMPORT '/x.css';",
    "@ import  url(/x.css);",
    "/* note */@imp\\2f*ort '/x.css';",
    "width: expression(alert(1));",
    "WIDTH: EXPRESSION (alert(1));",
    "background: url(javascript:alert(1));",
    "background: url(\"javascript:alert(1)\");",
    "behavior: url(/x.htc);",
    "-moz-binding: url(/x.xml#y);",
    "background: -ms-behavior: url(/x.htc);",
    "background-image: image-set('https://evil.example/x.png' 1x);",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: a remote url() is refused, a same-origin-relative one is kept", () => {
  for (const css of [
    "body { background: url(https://evil.example/x.png); }",
    "body { background: url('http://evil.example/x.png'); }",
    "body { background: url(//evil.example/x.png); }",
    "body { background: url(/\\evil.example/x.png); }",
    "body { background: url(javascript:alert(1)); }",
    "body { background: url(); }",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
  const keep = [
    "body { background: url(/blog/assets/x.png); }",
    "body { background: url('/blog/assets/x.png') no-repeat; }",
    "body { background: url( /blog/assets/x.png ); }",
    "body { background: url(\"/blog/assets/x.png\"); }",
  ];
  for (const css of keep) assert.equal(safeBlogCss(css), css, `${css} must be kept`);
});

test("safeBlogCss: an inline data: image is kept only for a raster type, never svg", () => {
  const raster = "body { background: url(data:image/png;base64,iVBORw0KGgo=); }";
  assert.equal(safeBlogCss(raster), raster);
  assert.equal(safeBlogCss("body { background: url(data:image/jpeg;base64,/9j/4AAQ); }").startsWith("body"), true);
  assert.equal(safeBlogCss("body { background: url(data:image/gif;base64,R0lGODlh); }").startsWith("body"), true);
  assert.equal(safeBlogCss("body { background: url(data:image/webp;base64,UklGRg==); }").startsWith("body"), true);
  for (const css of [
    "body { background: url(data:image/svg+xml;base64,PHN2Zz4=); }",
    "body { background: url('data:image/svg+xml,<svg onload=alert(1)>'); }",
    "body { background: url(data:text/html;base64,PHNjcmlwdD4=); }",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: over 64 KiB is refused, at the byte", () => {
  const atCap = "a".repeat(MAX_BLOG_CSS_BYTES);
  assert.equal(safeBlogCss(atCap), atCap, "exactly 64 KiB is allowed");
  const overCap = "a".repeat(MAX_BLOG_CSS_BYTES + 1);
  assert.equal(safeBlogCss(overCap), "");
  // The cap is in BYTES, not code units: 40k of a 2-byte character is over 64 KiB.
  assert.equal(safeBlogCss("\u00e9".repeat(40_000)), "");
});

test("safeBlogCss: an absent or empty value is not a refusal", () => {
  assert.equal(safeBlogCss(""), "");
  assert.equal(safeBlogCss(null), "");
  assert.equal(safeBlogCss(undefined), "");
  assert.equal(blogCssRefusal(""), null);
});

// --- (a4) the remote-resource checks read the whole decoded value ------------------------

/**
 * Each of these hides a `url(…)` behind something only ONE reading of the value
 * calls a comment: an escaped quote (`\"`) or a hex-escaped one (`\22`) closes a
 * string in the decoded text but not in the raw one, and a raw newline ends a
 * string (so the `*\/` that follows never closes the comment it looked like).
 * The remote-resource checks now read the WHOLE decoded value, comments and
 * strings included, so every one of them is refused.
 */
const ESCAPE_OR_NEWLINE_BEACONS = [
  // an escaped quote that decodes to a bare quote
  'a{content:"a\\"/*"} b{background:url(https://e.example/x)} c{content:"*/"}',
  // a hex-escaped quote
  'a{content:"\\22 /* "} b{background:url(https://e.example/x)} c{content:"*/"}',
  // a raw newline ends a CSS string, so the `*/` below never closes the comment
  [
    'a{content:"x',
    "}",
    'b{q:" /*',
    "}",
    "c{background:url(https://evil.example/x)}",
    "d{e:1} */",
  ].join("\n"),
];

test("safeBlogCss: a beacon behind a decoded escape or a raw newline is refused", () => {
  for (const css of ESCAPE_OR_NEWLINE_BEACONS) {
    assert.notEqual(blogCssRefusal(css), null, `${JSON.stringify(css)} must be refused`);
    assert.equal(safeBlogCss(css), "", `${JSON.stringify(css)} must be refused`);
  }
});

test("safeBlogCss: a remote url named inside a comment is refused", () => {
  for (const css of [
    "body { color: #111 } /* background: url(https://e.example/x.png) */",
    "/* see https://e.example/x */ body { color: #111 }",
    "body { color: #111 } /* url(//e.example/x.png) */",
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: a remote url named inside a content string is refused", () => {
  for (const css of [
    'body::before { content: "url(https://e.example/x.png)"; }',
    'body::before { content: "background: url(//e.example/x.png)"; }',
  ]) {
    assert.equal(safeBlogCss(css), "", `${css} must be refused`);
  }
});

test("safeBlogCss: an escaped quote inside a content string does not end it", () => {
  for (const css of [
    'body::before { content: "a\\"b"; }',
    "body::before { content: 'a\\'b'; }",
  ]) {
    assert.equal(blogCssRefusal(css), null, `${css} must be kept`);
    assert.equal(safeBlogCss(css), css, `${css} must be kept byte-for-byte`);
  }
});

test("safeBlogCss: comments, a same-origin url and a raster data url are still kept byte-for-byte", () => {
  const css = [
    "/* theme: a heron at dusk */",
    "body { background: #111 url(/blog/assets/x.png) no-repeat; }",
    'h1::before { content: "heron"; }',
    "body::after { background: url(data:image/png;base64,iVBORw0KGgo=); }",
    "/* end */",
  ].join("\n");
  assert.equal(blogCssRefusal(css), null);
  assert.equal(safeBlogCss(css), css, "an ordinary theme is untouched");
});

test("safeBlogCss: an unescaped newline inside a quoted string is refused", () => {
  for (const css of [
    'body::before { content: "a\nb"; }',
    "body::before { content: 'a\nb'; }",
    'body { font-family: "a\rb"; }',
    'body { font-family: "a\fb"; }',
  ]) {
    assert.equal(safeBlogCss(css), "", `${JSON.stringify(css)} must be refused`);
  }
  // An ESCAPED newline is a continuation, not an end: it stays inside the
  // content string like any other escape (and this one names no resource).
  const continued = 'body::before { content: "a\\\nb"; }';
  assert.equal(blogCssRefusal(continued), null, "an escaped newline is still one string");
  assert.equal(safeBlogCss(continued), continued);
});

test("safeBlogCss: a quoted string left open at the end of the value is refused", () => {
  for (const css of [
    'body::before { content: "abc',
    "body::before { content: 'abc }",
    'body { font-family: "Fraunces }',
    'body { background: url(/x.png); } body::before { content: "a\\"',
  ]) {
    assert.equal(safeBlogCss(css), "", `${JSON.stringify(css)} must be refused`);
  }
});

// --- (b) a refused value leaves the rest of the page intact ---------------------------------

test("GET /blog: the hostile custom CSS is refused and the page still renders", async () => {
  const r = await get("/blog");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes(BREAKOUT), false, "the payload must appear nowhere");
  assert.equal(r.text.includes("alert('pwned')"), false);
  // The rest of the page is untouched: the shell, its own CSS and the post list.
  assert.match(r.text, /<style>/, "the blog's own design CSS still renders");
  assert.match(r.text, /class="blog-header"/);
  assert.match(r.text, /class="post-grid"/);
  assert.match(r.text, /A heron post/);
});

test("GET /blog: a harmless custom CSS still reaches the page", async () => {
  await setSetting("blog_custom_css", "body{background:#123456}");
  try {
    const r = await get("/blog");
    assert.equal(r.status, 200);
    assert.match(r.text, /body\{background:#123456\}/, "the owner's theme is still applied");
  } finally {
    await setSetting("blog_custom_css", `body{background:#111}${BREAKOUT}`);
  }
});

test("GET /blog/:slug: the hostile custom CSS is refused there too", async () => {
  const r = await get("/blog/heron-post");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes(BREAKOUT), false);
  assert.match(r.text, /<div class="body">/, "the post body still renders");
});

/**
 * Render `/blog` with one stored value and hand back the response plus the
 * number of `</style>` it carries. A refused value must leave the page's OWN
 * style element exactly as it was: opened once, closed once.
 */
async function blogWithStoredCss(value) {
  await setSetting("blog_custom_css", value);
  try {
    const r = await get("/blog");
    return { ...r, styleCloses: (r.text.match(/<\/style>/g) || []).length };
  } finally {
    await setSetting("blog_custom_css", `body{background:#111}${BREAKOUT}`);
  }
}

test("GET /blog: a stored `<!--` renders no custom CSS and no injected markup", async () => {
  const r = await blogWithStoredCss("<!--");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<!--"), false, "the stored bytes appear nowhere in the response");
  assert.equal(/<script/i.test(r.text), false, "no script tag was introduced");
  assert.equal(/<img/i.test(r.text), false, "no image tag was introduced");
  assert.equal(r.styleCloses, 1, "the page's own style element still closes exactly once");
  assert.match(r.text, /<style>/, "the blog's own design CSS still renders");
  assert.match(r.text, /class="blog-header"/);
  assert.match(r.text, /class="post-grid"/);
  assert.match(r.text, /A heron post/);
});

test("GET /blog: a stored `</style><script>` renders no custom CSS and no injected markup", async () => {
  const r = await blogWithStoredCss("</style><script>alert('inert')");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("</style><script>"), false, "the stored bytes appear nowhere");
  assert.equal(r.text.includes("alert('inert')"), false);
  assert.equal(/<script/i.test(r.text), false, "no script tag was introduced");
  assert.equal(r.styleCloses, 1, "the page's own style element still closes exactly once");
  assert.match(r.text, /class="post-grid"/);
});

test("the dashboard's own draft preview goes through the same gate", async () => {
  // panels/blog.js renders the preview with pageShell and the blog settings it
  // read from crow.db — the dashboard's origin, so a breakout here would be
  // script in the owner's session.
  const { getBlogSettings, pageShell } = await import("../servers/gateway/routes/blog-public.js");
  const settings = await getBlogSettings(db);
  const html = pageShell(settings, { title: "Preview", content: "<p>hello</p>" });
  assert.equal(html.includes(BREAKOUT), false);
  assert.equal(html.includes("alert('pwned')"), false);
  assert.match(html, /<p>hello<\/p>/);
});

// --- (c) the write side refuses the same values ---------------------------------------------

test("crow_blog_customize_theme refuses a value the blog would not render, and writes nothing", async () => {
  const { createBlogServer } = await import("../servers/blog/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const blog = createBlogServer(DB_FILE);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([blog.connect(serverTransport)]);
  const client = new Client({ name: "blog-public-custom-css", version: "0" });
  await client.connect(clientTransport);
  openServers.push({ close: async () => { try { await client.close(); } catch { /* gone */ } try { await blog.close(); } catch { /* gone */ } } });

  const stored = async () => (await db.execute({
    sql: "SELECT value FROM dashboard_settings WHERE key = 'blog_custom_css'",
    args: [],
  })).rows[0]?.value;
  const before = await stored();

  for (const css of [
    BREAKOUT,
    "\\3c/style\\3e",
    "@import url(/x.css);",
    "body { background: url(https://evil.example/x.png); }",
    COMMENT_IN_STRING[0],
  ]) {
    const r = await client.callTool({ name: "crow_blog_customize_theme", arguments: { css } });
    const text = (r.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
    assert.equal(r.isError, true, `${css.slice(0, 24)} must be refused`);
    assert.match(text, /Custom CSS not saved/, "the refusal is one plain line");
    assert.equal(text.includes(css.slice(0, 20)), false, "the refusal never echoes the value");
    assert.equal(await stored(), before, "nothing was written");
  }

  // 116 R4: a renderable value is not REFUSED for what it is — but saving a public setting is the
  // owner's act, and this stdio server carries no positive owner (no owner credential, and no owner
  // actor), so the save is refused with the fixed settings line and NOTHING is written.
  const ok = await client.callTool({ name: "crow_blog_customize_theme", arguments: { css: "body{background:#012345}" } });
  assert.equal(ok.isError, true, "a non-owner does not save it either");
  const okText = (ok.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  assert.equal(okText, "Settings refused: changing the public blog's settings needs the Crow dashboard or the gateway connection.");
  assert.equal(await stored(), before, "a renderable value is not written either");
});

// --- (d) every other blog_* setting is escaped or allowlisted --------------------------------

test("a hostile title, tagline and author are escaped on /blog", async () => {
  const r = await get("/blog");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<script>alert('title')"), false);
  assert.equal(r.text.includes("<img src=x onerror="), false);
  assert.match(r.text, /&lt;script&gt;/, "the title's tag is text, not markup");
  assert.match(r.text, /&lt;img src=x onerror=/, "the tagline's tag is text, not markup");
});

test("a hostile title, tagline and author are escaped on /blog/:slug", async () => {
  const r = await get("/blog/heron-post");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<script>alert("), false);
  assert.match(r.text, /&lt;script&gt;alert\(/, "the header title is escaped");
  assert.match(r.text, /name="author" content="[^"]*&lt;\/title&gt;/, "the author meta tag is escaped");
});

test("a hostile title, tagline and author are escaped in both feeds", async () => {
  for (const path of ["/blog/feed.xml", "/blog/feed.atom"]) {
    const r = await get(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.text.includes("<script>"), false, `${path}: no raw script tag`);
    assert.match(r.text, /&lt;script&gt;alert\(/, `${path}: the title is escaped`);
  }
});

test("a hostile title, tagline and author are escaped in the podcast feed", async () => {
  const r = await get("/blog/podcast.xml");
  assert.equal(r.status, 200);
  assert.equal(r.text.includes("<script>"), false);
  assert.match(r.text, /&lt;script&gt;alert\(/);
});

test("a hostile title is escaped on the songbook pages", async () => {
  for (const path of ["/blog/songbook", "/blog/songbook/song-one"]) {
    const r = await get(path);
    assert.equal(r.status, 200, path);
    assert.equal(r.text.includes("<script>"), false, `${path}: no raw script tag`);
    assert.match(r.text, /&lt;script&gt;alert\(/, `${path}: the blog title is escaped`);
  }
});

test("the theme mode is allowlisted by comparison, never printed", async () => {
  await setSetting("blog_theme_blog_mode", `dark"><script>alert('mode')</script>`);
  try {
    const r = await get("/blog");
    assert.equal(r.status, 200);
    assert.equal(r.text.includes("alert('mode')"), false, "an unknown theme mode prints nothing");
    assert.match(r.text, /<body class="/, "the body still has its theme class attribute");
  } finally {
    await setSetting("blog_theme_blog_mode", "dark");
  }
});

// --- (e) a URL or an address setting is printed only in a shape that is one ------------------

/**
 * A value that is not an `http:`/`https:` URL, and must therefore print no
 * `<itunes:image>` at all. Each one carries `COVER_MARKER` so a leak is visible
 * even where the bytes would be XML-escaped.
 */
const NOT_A_URL = [
  "javascript:alert('COVER_MARKER')",
  "JavaScript:alert('COVER_MARKER')",
  "data:text/html;base64,PHNjcmlwdD5hbGVydCgnQ09WRVJfTUFSS0VSJyk8L3NjcmlwdD4=",
  "data:image/png;base64,iVBORw0KGgo=",
  "//evil.example/COVER_MARKER.png",
  "/relative/COVER_MARKER.png",
  "file:///tmp/COVER_MARKER.png",
  "https://example.invalid/COVER_MARKER.png\" onload=\"alert(1)",
  "https://example.invalid/COVER MARKER.png",
  "not a url at all",
];

/** A value that is not a plain email shape, and must therefore print nothing. */
const NOT_AN_EMAIL = [
  "\"><script>alert('EMAIL_MARKER')</script>",
  "javascript:alert('EMAIL_MARKER')",
  "EMAIL_MARKER",
  "EMAIL_MARKER@",
  "@EMAIL_MARKER.invalid",
  "EMAIL_MARKER@localhost",
  "EMAIL_MARKER@@example.invalid",
  "EMAIL MARKER@example.invalid",
];

test("safePublicUrl and safePublicEmail: only an http(s) URL and a plain address are kept", () => {
  for (const value of NOT_A_URL) assert.equal(safePublicUrl(value), "", `${value} must be omitted`);
  assert.equal(safePublicUrl("https://example.invalid/cover.png"), "https://example.invalid/cover.png");
  assert.equal(safePublicUrl("http://example.invalid/cover.png?v=2#x"), "http://example.invalid/cover.png?v=2#x");
  for (const value of [null, undefined, 7, {}, ""]) assert.equal(safePublicUrl(value), "");

  for (const value of NOT_AN_EMAIL) assert.equal(safePublicEmail(value), "", `${value} must be omitted`);
  assert.equal(safePublicEmail("owner@example.invalid"), "owner@example.invalid");
  assert.equal(safePublicEmail(" first.last+tag@example.co.uk "), "first.last+tag@example.co.uk", "outer whitespace is trimmed");
  for (const value of [null, undefined, 7, {}, ""]) assert.equal(safePublicEmail(value), "");
});

test("getBlogSettings omits a cover URL and an owner email it cannot vouch for", async () => {
  const { getBlogSettings } = await import("../servers/gateway/routes/blog-public.js");
  await setSetting("blog_podcast_cover_url", "javascript:alert('unit')");
  await setSetting("blog_podcast_owner_email", "javascript:alert('unit')");
  try {
    const refused = await getBlogSettings(db);
    assert.equal(refused.podcastCoverUrl, "", "a javascript: cover URL is not handed to any print site");
    assert.equal(refused.podcastOwnerEmail, "", "nor is a non-address");
  } finally {
    await setSetting("blog_podcast_cover_url", "");
    await setSetting("blog_podcast_owner_email", "");
  }
  const empty = await getBlogSettings(db);
  assert.equal(empty.podcastCoverUrl, "");
  assert.equal(empty.podcastOwnerEmail, "");
});

test("the podcast feed prints a cover URL only when it is an http(s) URL", async () => {
  try {
    for (const cover of NOT_A_URL) {
      await setSetting("blog_podcast_cover_url", cover);
      const r = await get("/blog/podcast.xml");
      assert.equal(r.status, 200, cover);
      assert.equal(r.text.includes("itunes:image"), false, `${cover} must print no show artwork`);
      assert.equal(r.text.includes("COVER_MARKER"), false, `${cover} must appear nowhere`);
    }
    // A real URL is printed, so the omission above is about the value's shape.
    await setSetting("blog_podcast_cover_url", "https://example.invalid/cover.png");
    const ok = await get("/blog/podcast.xml");
    assert.match(ok.text, /<itunes:image href="https:\/\/example\.invalid\/cover\.png"\/>/);
  } finally {
    await setSetting("blog_podcast_cover_url", "");
  }
});

test("the podcast feed prints an owner email only when it is a plain address", async () => {
  try {
    for (const email of NOT_AN_EMAIL) {
      await setSetting("blog_podcast_owner_email", email);
      const r = await get("/blog/podcast.xml");
      assert.equal(r.status, 200, email);
      assert.equal(r.text.includes("EMAIL_MARKER"), false, `${email} must be omitted`);
      assert.match(r.text, /<itunes:email><\/itunes:email>/, "the element stays empty, never carries the value");
    }
    await setSetting("blog_podcast_owner_email", "owner@example.invalid");
    const ok = await get("/blog/podcast.xml");
    assert.match(ok.text, /<itunes:email>owner@example\.invalid<\/itunes:email>/);
  } finally {
    await setSetting("blog_podcast_owner_email", "");
  }
});