/**
 * The public report links guide (Reports Task 6d, run 2; rev 4 item 5 and rev 4.1 B4).
 *
 * The feature is one listener and four ways to put something in front of it, so the guide is the only
 * place an owner can learn which address to save and what NOT to do to it. What this suite pins:
 *
 *   1. the four fronts are there — the Tailscale artifacts sidecar with Funnel 8443, a Caddy on this
 *      host or a VPS, a Cloudflare Tunnel, and tailnet-only Serve — and each one carries the three
 *      things it must: map ONLY the listener's port, never add or strip response headers on that host,
 *      and the address to save in Settings plus press Check;
 *   2. the invariant is stated (the listener is the only public mapping), and how to turn links off;
 *   3. the Cloudflare note is in plain words: a cache bypass for the whole hostname, and that the
 *      tunnel's logs record every link, so a household that minds uses the sidecar or tailnet-only;
 *   4. it is in the docs sidebar next to Mail;
 *   5. the page passes the public-hygiene check and carries PLACEHOLDERS only — no real host, address
 *      or phone number. The hygiene check runs here over this one file's text (the module's own
 *      checkContent and allowlist), so it needs no git and no other tracked file.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GUIDE = join(ROOT, "docs", "guide", "report-public-links.md");
const TEXT = readFileSync(GUIDE, "utf8");
const CONFIG = readFileSync(join(ROOT, "docs", ".vitepress", "config.ts"), "utf8");

const { checkContent, loadAllowlist } = await import("../scripts/check-public-hygiene.mjs");
const ALLOW = loadAllowlist(readFileSync(join(ROOT, "scripts", "public-hygiene-allowlist.txt"), "utf8"));

/** One `## (x) …` front section's text, keyed by its letter. */
function frontSection(letter) {
  const start = TEXT.indexOf(`## (${letter})`);
  assert.ok(start > -1, `the guide has a front (${letter})`);
  const next = TEXT.indexOf("\n## ", start + 1);
  return TEXT.slice(start, next === -1 ? undefined : next);
}

test("the guide has the four fronts, each with the listener-only mapping, the header rule, the address and Check", () => {
  for (const [letter, label] of [
    ["a", /Tailscale/i],
    ["b", /Caddy/i],
    ["c", /Cloudflare Tunnel/i],
    ["d", /tailnet/i],
  ]) {
    const section = frontSection(letter);
    assert.match(section.split("\n")[0], label, `front (${letter}) is the front it says it is`);
    assert.match(section, /\*\*Map:\*\*/, `(${letter}) says what to map`);
    assert.match(section, /\*\*Headers:\*\*/, `(${letter}) says not to add or strip the listener's headers`);
    assert.match(section, /\*\*Address to save:\*\*/, `(${letter}) names the address to save`);
    assert.match(section, /\*\*Check:\*\*/, `(${letter}) says to press Check`);
    assert.match(section, /listener/i, `(${letter}) maps the listener, not something else`);
  }
  // (a) the sidecar reads serve.json once, at container start.
  assert.match(frontSection("a"), /Restart the sidecar container after editing `serve\.json`/);
  assert.match(frontSection("a"), /8443/);
  // (b) the exact directive that must never be there.
  const b = frontSection("b");
  assert.match(b, /do not use `header_down -Content-Security-Policy`/);
  // (c) the cache rule and the log caveat, in plain words.
  const c = frontSection("c");
  assert.match(c, /Cache Rule that bypasses the cache for the whole hostname/);
  assert.match(c, /logs record \*\*every link\*\*/);
  assert.match(c, /use \(a\) or \(d\) instead/);
  assert.match(c, /Transform Rule/);
  // (d) links only open on tailnet devices.
  assert.match(frontSection("d"), /Serve\*\* \(not Funnel\)|Serve \(not Funnel\)/);
  assert.match(frontSection("d"), /only opens on a device signed in to your tailnet/);
});

test("the invariant, the shared header rule, the settings address and turning links off are stated", () => {
  assert.match(TEXT, /The listener is the ONLY thing you map in public|the listener is the ONLY thing you map in public/i,
    "the invariant sentence");
  assert.match(TEXT, /Map only the listener's port/, "map only the listener's port");
  assert.match(TEXT, /Never add or strip response headers on that host/, "never touch the headers");
  assert.match(TEXT, /header_down -Content-Security-Policy/, "the Caddy directive by name");
  assert.match(TEXT, /Transform Rule on CSP/, "and Cloudflare's");
  assert.match(TEXT, /Settings → Remote tool exposure → Public report\s+links|Settings → Remote tool exposure → Public report links/,
    "the exact place the address is saved");
  assert.match(TEXT, /node scripts\/cli\/reports-public-origin\.mjs set/, "and the CLI twin");
  assert.match(TEXT, /press \*\*Check\*\*/, "press Check");
  assert.match(TEXT, /## Turning links off/, "and how to turn links off");
  assert.match(TEXT, /reports-public-origin\.mjs clear/, "including the clear verb");
  assert.match(TEXT, /remove the public mapping/, "and the front's own off switch");
  // The address lives in an owner file, never a database row.
  assert.match(TEXT, /<CROW_HOME>\/secrets\/reports-public-origin\.json/);
});

test("the guide is in the docs sidebar next to Mail", () => {
  assert.match(CONFIG, /\{ text: 'Public report links', link: '\/guide\/report-public-links' \}/,
    "the sidebar entry exists");
  const mailAt = CONFIG.indexOf("{ text: 'Mail', link: '/guide/mail' },");
  const linksAt = CONFIG.indexOf("{ text: 'Public report links', link: '/guide/report-public-links' },");
  assert.ok(mailAt > -1 && linksAt > mailAt, "it sits right after Mail in the guide list");
  assert.ok(linksAt - mailAt < 200, "immediately after it");
});

test("the guide passes the public-hygiene check and names only placeholder hosts", () => {
  const violations = checkContent("docs/guide/report-public-links.md", TEXT, { allow: ALLOW });
  assert.deepEqual(violations.map((v) => `line ${v.line}: ${v.rule}`), []);

  // Every URL the page prints has a placeholder (or loopback) authority: no real host slipped in.
  const allowedHosts = new Set(["reports.example.com", "crow.example.ts.net", "127.0.0.1"]);
  const hosts = [...TEXT.matchAll(/https?:\/\/([^/\s`'")]+)/g)]
    .map((m) => m[1])
    // `<listener bind address>` is a placeholder the page spells out in backticks, not an authority.
    .filter((h) => !h.startsWith("<"));
  assert.ok(hosts.length > 0, "the page shows addresses (otherwise this check proves nothing)");
  for (const host of hosts) {
    const name = host.replace(/:\d+$/, "").replace(/^\*\./, "");
    assert.equal(allowedHosts.has(name), true, `placeholder host only, got ${name}`);
  }
  // The two approved placeholders are the ones the strings Doc and the CLI use.
  assert.match(TEXT, /reports\.example\.com/);
  assert.match(TEXT, /crow\.example\.ts\.net/);
});