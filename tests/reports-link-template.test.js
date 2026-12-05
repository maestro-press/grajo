// The `link_template` block: one link per item, built from the item's own fields onto a host the report
// already has approved. Its output becomes a mailable allowed link, so the block is source-bearing (the
// template is in `sourcesHash`, the owner taps it) and the host is re-checked at run time.
//
// Harness: a real init-db'd scratch crow.db, a real approved host through the steps module (the same
// seal the source blocks read), the block's own `run`, and the real document assembler and mail
// sanitiser for the "mail carries only allowed links" case.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "reports-link-template-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const { createDbClient } = await import("../servers/db.js");
const { createKeychainKey, loadKeychainKey } = await import("../servers/gateway/keychain/key.js");
const { approveHost, proposeHost } = await import("../servers/gateway/reports/steps.js");
const { createReport } = await import("../servers/gateway/reports/store.js");
const { linkTemplateBlock, MAX_LINKS_PER_BLOCK } = await import(
  "../servers/gateway/reports/blocks/shape/link-template.js"
);
const { BLOCKS, blockRegistry, validateRecipe } = await import("../servers/gateway/reports/blocks/index.js");
const { sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
const { assembleDocument, itemLinks } = await import("../servers/gateway/reports/document.js");
const { normalizeAllowedLinks, MAX_ALLOWED_LINKS } = await import("../servers/gateway/reports/artifact-bridge.js");
const { sanitizeOutgoing } = await import("../servers/gateway/reports/email/sanitize-outgoing.js");
const { markUntrusted, isUntrustedItem } = await import("../servers/gateway/reports/untrusted-items.js");

const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const HOST = "www.sec.gov";
const TEMPLATE = `https://${HOST}/Archives/edgar/data/1045810/{accessionNumber|nodash}/{primaryDocument}`;
const key = createKeychainKey({ crowHome: HOME });
const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") }, stdio: "pipe", cwd: REPO,
  });
});

let n = 0;
function deps() {
  return {
    loadSeed: () => ({ seed: key.seed }),
    loadKeychainKey: () => loadKeychainKey({ crowHome: HOME }),
    now: () => T0,
    crowHome: HOME,
  };
}

/** A report with `host` approved (or none), and the block's ctx over it. */
async function ctxFor(settings, { host = HOST } = {}) {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const file = join(dir, "crow.db");
  copyFileSync(MASTER, file);
  const db = createDbClient(file);
  open.push(db);
  const { id } = await createReport(db, { projectId: 7, owner: "owner", botId: "bot-1", title: "Filings" });
  if (host) {
    await proposeHost(db, deps(), { reportId: id, host });
    await approveHost(db, deps(), { reportId: id, host, actor: OWNER });
  }
  return {
    db, deps: deps(), report: { id }, run: { trigger: "manual" }, live: null,
    block: { id: "lnk", type: "link_template", settings }, blockId: "lnk", sources: new Map(),
  };
}

async function run(settings, items, opts) {
  const ctx = await ctxFor(settings, opts);
  return linkTemplateBlock.run(ctx, { items, sections: [] });
}

const SETTINGS = Object.freeze({ field: "filing_url", template: TEMPLATE });
const FILING = Object.freeze({ accessionNumber: "0001045810-24-000316", primaryDocument: "nvda-20241027.htm" });
const codes = (out) => (out.warnings ?? []).map((w) => (typeof w === "string" ? w : w.message ?? w.code));

/* ------------------------------------------------------------------ registry and seal */

test("link_template is a source-bearing shape block in the registry", () => {
  assert.equal(BLOCKS.link_template.kind, "shape");
  assert.equal(BLOCKS.link_template.sourceBearing, true);
  assert.deepEqual({ ...blockRegistry.link_template }, { sourceBearing: true, kind: "shape" });
});

test("a template or field change moves sourcesHash, and the block counts at all", () => {
  const recipe = (settings) => ({ blocks: [{ id: "lnk", type: "link_template", settings }] });
  const base = sourcesHash(recipe(SETTINGS), blockRegistry);
  assert.notEqual(base, sourcesHash({ blocks: [] }, blockRegistry), "adding the block moves the hash");
  assert.notEqual(base, sourcesHash(recipe({ ...SETTINGS, template: TEMPLATE + "x" }), blockRegistry));
  assert.notEqual(base, sourcesHash(recipe({ ...SETTINGS, field: "other" }), blockRegistry));
  assert.equal(base, sourcesHash(recipe({ ...SETTINGS }), blockRegistry));
});

/* ------------------------------------------------------------------ validate */

test("validate: the settings it accepts, and the error token each refusal names", () => {
  const v = linkTemplateBlock.validate;
  assert.deepEqual(v(SETTINGS), []);
  assert.deepEqual(v(null), ["settings"]);
  assert.deepEqual(v({ ...SETTINGS, extra: 1 }), ["settings"]);
  for (const field of [undefined, "", 5, "has space", "a.b", "x".repeat(33), "__proto__"]) {
    assert.ok(v({ ...SETTINGS, field }).includes("field"), `field ${String(field)}`);
  }
  for (const template of [undefined, "", 5, "x".repeat(513) ]) {
    assert.ok(v({ ...SETTINGS, template }).includes("template"), `template ${String(template).slice(0, 12)}`);
  }
  // origin: https only, a literal host, no userinfo, port, fragment or placeholder in the origin
  for (const template of [
    "http://www.sec.gov/a/{x}", "ftp://www.sec.gov/a", "//www.sec.gov/a/{x}", "/a/{x}",
    "https://{host}/a", "https://www.{x}.gov/a", "https://user@www.sec.gov/a/{x}",
    "https://www.sec.gov:8443/a/{x}", "https://www.sec.gov@evil.example/{x}", "https://127.0.0.1/a/{x}",
    "https://www.sec.gov", "https://www.sec.gov/a#frag/{x}", "https://WWW.SEC.GOV/a/{x}", "https://localhost/{x}",
  ]) {
    const found = v({ ...SETTINGS, template });
    assert.ok(found.length > 0, `refused: ${template}`);
    assert.ok(found.every((t) => t.startsWith("template")), `a template token: ${template}`);
  }
  assert.ok(v({ ...SETTINGS, template: "https://{h}/a" }).includes("template.origin"));
  // placeholders: a name, an optional |nodash, at most 8, never unbalanced, no other filter
  for (const template of [
    "https://www.sec.gov/a/{}", "https://www.sec.gov/a/{x|upper}", "https://www.sec.gov/a/{x", "https://www.sec.gov/a/x}",
    "https://www.sec.gov/a/{{x}}", "https://www.sec.gov/a/{x-y}", "https://www.sec.gov/a/{x|nodash|nodash}",
    "https://www.sec.gov/a/" + "{x}".repeat(9),
  ]) {
    assert.ok(v({ ...SETTINGS, template }).includes("template.placeholder"), `placeholder: ${template}`);
  }
  assert.deepEqual(v({ ...SETTINGS, template: "https://www.sec.gov/a/" + "{x}/".repeat(8) }), []);
  assert.deepEqual(v({ ...SETTINGS, template: "https://www.sec.gov/a?q={x}&r={y.z}" }), []);
  assert.ok(v({ ...SETTINGS, template: "https://www.sec.gov/a b/{x}" }).includes("template"), "a space");
  assert.ok(v({ ...SETTINGS, template: "https://www.sec.gov/a\n/{x}" }).includes("template"), "a newline");
});

test("validateRecipe names the block's path", () => {
  const bad = { blocks: [{ id: "lnk", type: "link_template", settings: { ...SETTINGS, template: "http://www.sec.gov/{x}" } }] };
  assert.ok(validateRecipe(bad).some((e) => e.startsWith("blocks[0].template")));
  assert.deepEqual(validateRecipe({ blocks: [{ id: "lnk", type: "link_template", settings: SETTINGS }] }), []);
});

/* ------------------------------------------------------------------ the happy path */

test("the saved NVDA EDGAR filing builds one link, dashes removed from the accession number", async () => {
  const out = await run(SETTINGS, [{ ...FILING, form: "10-Q" }]);
  assert.equal(
    out.items[0].filing_url,
    "https://www.sec.gov/Archives/edgar/data/1045810/000104581024000316/nvda-20241027.htm",
  );
  assert.equal(out.items[0].form, "10-Q", "the item's other fields stay");
  assert.equal(codes(out).length, 0);
});

test("a dotted placeholder reads a nested field, and a number is used as written", async () => {
  const out = await run(
    { field: "u", template: "https://www.sec.gov/a/{a.b}?n={n}" },
    [{ a: { b: "x y" }, n: 12 }],
  );
  assert.equal(out.items[0].u, "https://www.sec.gov/a/x%20y?n=12");
});

/* ------------------------------------------------------------------ injection */

const INJECTIONS = [
  ["../", "path traversal"], ["..", "dot-dot alone"], [".", "dot alone"], ["a/../../b", "embedded traversal"],
  ["@evil.example", "userinfo"], ["evil.example@x", "userinfo mid"], ["//evil.example/x", "network-path"],
  ["/evil", "slash"], ["\\evil", "backslash"], ["a#b", "fragment"], ["a?b=c", "query"], ["a&b=c", "ampersand"],
  ["a\nb", "newline"], ["a\r\nHost: evil", "crlf"], ["a\tb", "tab"], ["a b", "space"], ["a\u0000b", "nul"],
  ["%2e%2e%2f", "pre-encoded traversal"], ["%00", "pre-encoded nul"], ["évil/ü", "unicode"],
  ["‮evil", "bidi override"], ["https://evil.example/", "a whole URL"], [":", "colon"], ["a;b", "semicolon"],
];

test("injection table: every field value stays one encoded path segment on the template's own host", async () => {
  const ctx = await ctxFor({ field: "u", template: "https://www.sec.gov/Archives/{v}/doc" });
  for (const [value, label] of INJECTIONS) {
    const out = await linkTemplateBlock.run(ctx, { items: [{ v: value }], sections: [] });
    const link = out.items[0].u;
    if (link === undefined) continue; // refused outright (".", "..") is also safe
    const url = new URL(link);
    assert.equal(url.protocol, "https:", label);
    assert.equal(url.hostname, HOST, label);
    assert.equal(url.username + url.password + url.port, "", label);
    assert.equal(url.hash, "", label);
    assert.equal(url.search, "", label);
    assert.match(url.pathname, /^\/Archives\/[^/]+\/doc$/, `${label}: ${link}`);
    assert.ok(!/[\s\\]/.test(link), `${label}: no raw whitespace or backslash`);
    assert.ok(!url.pathname.split("/").includes(".."), `${label}: no dot segment`);
  }
});

test("a lone dot-segment value gets no link, so '..' can never climb the path", async () => {
  for (const value of [".", ".."]) {
    const out = await run({ field: "u", template: "https://www.sec.gov/Archives/{v}/doc" }, [{ v: value }]);
    assert.equal(out.items[0].u, undefined, value);
    assert.ok(codes(out).includes("link_value_invalid"), value);
  }
});

test("a value in a query position cannot add a parameter", async () => {
  const out = await run({ field: "u", template: "https://www.sec.gov/s?q={v}" }, [{ v: "a&admin=1#x" }]);
  const url = new URL(out.items[0].u);
  assert.deepEqual([...url.searchParams.keys()], ["q"]);
  assert.equal(url.searchParams.get("q"), "a&admin=1#x");
});

test("a value that is an object, array, boolean or lone surrogate gets no link", async () => {
  for (const bad of [{ a: 1 }, ["x"], true, "\ud800", "x".repeat(513)]) {
    const out = await run({ field: "u", template: "https://www.sec.gov/a/{v}" }, [{ v: bad }]);
    assert.equal(out.items[0].u, undefined);
    assert.ok(codes(out).includes("link_value_invalid"));
  }
});

test("a result over 2048 characters gets no link", async () => {
  const long = "a".repeat(500);
  const out = await run(
    { field: "u", template: "https://www.sec.gov/{a}/{b}/{c}/{d}/{e}" },
    [{ a: long, b: long, c: long, d: long, e: long }],
  );
  assert.equal(out.items[0].u, undefined);
  assert.ok(codes(out).includes("link_value_invalid"));
});

/* ------------------------------------------------------------------ host rule */

test("a template host the report has not approved builds no link and says so", async () => {
  const out = await run(SETTINGS, [FILING], { host: "example.com" });
  assert.equal(out.items[0].filing_url, undefined);
  assert.deepEqual(codes(out), ["link_host_unapproved"]);
});

test("a report with no approved host at all builds no link", async () => {
  const out = await run(SETTINGS, [FILING], { host: null });
  assert.equal(out.items[0].filing_url, undefined);
  assert.deepEqual(codes(out), ["link_host_unapproved"]);
});

test("a wildcard host approval covers a template host under it", async () => {
  const out = await run(SETTINGS, [FILING], { host: "*.sec.gov" });
  assert.ok(out.items[0].filing_url.startsWith("https://www.sec.gov/"));
});

test("a stored template that is http (never validated) builds nothing", async () => {
  const out = await run({ ...SETTINGS, template: "http://www.sec.gov/a/{accessionNumber}" }, [FILING]);
  assert.equal(out.items[0].filing_url, undefined);
  assert.ok(codes(out).length > 0);
});

test("a database that cannot answer means no host is approved", async () => {
  const ctx = await ctxFor(SETTINGS);
  const out = await linkTemplateBlock.run({ ...ctx, db: null }, { items: [FILING], sections: [] });
  assert.equal(out.items[0].filing_url, undefined);
  assert.deepEqual(codes(out), ["link_host_unapproved"]);
});

/* ------------------------------------------------------------------ missing field, caps */

test("a missing or empty field builds no link for that item and warns once", async () => {
  const items = [{ accessionNumber: "1-2-3" }, { ...FILING }, { accessionNumber: "", primaryDocument: "a.htm" },
    { accessionNumber: null, primaryDocument: "a.htm" }];
  const out = await run(SETTINGS, items);
  assert.equal(out.items.length, 4);
  assert.deepEqual(out.items.map((i) => i.filing_url !== undefined), [false, true, false, false]);
  assert.deepEqual(codes(out), ["link_value_missing"], "one warning, not one per item");
});

test("at most 500 links per block: the rest of the items have none, with a links_capped warning", async () => {
  assert.equal(MAX_LINKS_PER_BLOCK, 500);
  const items = Array.from({ length: 501 }, (_, i) => ({ accessionNumber: `0001-24-${i}`, primaryDocument: "a.htm" }));
  const out = await run(SETTINGS, items);
  assert.equal(out.items.length, 501, "no item is dropped");
  assert.equal(out.items.filter((i) => i.filing_url).length, 500);
  assert.equal(out.items[500].filing_url, undefined);
  assert.deepEqual(codes(out), ["links_capped"]);
});

test("exactly 500 is not capped, and a missing value does not use up the cap", async () => {
  const items = Array.from({ length: 500 }, (_, i) => ({ accessionNumber: `0001-24-${i}`, primaryDocument: "a.htm" }));
  const out = await run(SETTINGS, [{ nothing: 1 }, ...items]);
  assert.equal(out.items.filter((i) => i.filing_url).length, 500);
  assert.deepEqual(codes(out), ["link_value_missing"]);
});

test("one link per item: only the named field is written", async () => {
  const out = await run(SETTINGS, [FILING]);
  assert.deepEqual(Object.keys(out.items[0]).sort(), ["accessionNumber", "filing_url", "primaryDocument"]);
});

test("the block never mutates the items it was handed", async () => {
  const items = [{ ...FILING }];
  const frozen = Object.freeze(items.map((i) => Object.freeze({ ...i })));
  await run(SETTINGS, frozen);
  assert.deepEqual(items, [{ ...FILING }]);
});

test("an item a custom step produced stays marked untrusted after it gets a link", async () => {
  const item = { ...FILING };
  markUntrusted([item]);
  const out = await run(SETTINGS, [item]);
  assert.equal(isUntrustedItem(out.items[0]), true);
  assert.deepEqual(itemLinks(out.items), [], "so its link does not join the allow-list");
});

/* ------------------------------------------------------------------ the allow-list and mail */

test("the built link reaches allowedLinks, and the mail keeps it while a rogue link is removed", async () => {
  const out = await run(SETTINGS, [FILING]);
  const link = out.items[0].filing_url;
  const doc = assembleDocument({ items: out.items, sections: [{ markdown: "## Filings\n\nbody" }] });
  assert.deepEqual(doc.allowedLinks, [link]);
  assert.deepEqual(normalizeAllowedLinks(itemLinks(out.items)), [link]);
  const rogue = "https://evil.example/steal";
  const mail = sanitizeOutgoing(
    { html: `<p><a href="${link}">filing</a> <a href="${rogue}">x</a></p>`, text: `${link}\n${rogue}` },
    doc.allowedLinks,
  );
  assert.ok(mail.html.includes(link) && mail.text.includes(link));
  assert.ok(!mail.html.includes(rogue) && !mail.text.includes(rogue), "a link off the list is gone");
});

test("every link the block builds is on the list the mail judges by", async () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ accessionNumber: `0001-24-${i}`, primaryDocument: `d${i}.htm` }));
  const out = await run(SETTINGS, items);
  const doc = assembleDocument({ items: out.items });
  assert.deepEqual(doc.allowedLinks, out.items.map((i) => i.filing_url));
});

/* ------------------------------------------------------------------ review fixes */

test("field refuses names that shadow Object.prototype members, and anything starting with __", () => {
  const v = linkTemplateBlock.validate;
  for (const field of ["toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
    "toLocaleString", "constructor", "toJSON", "__proto__", "__x", "__defineGetter__"]) {
    assert.ok(v({ ...SETTINGS, field }).includes("field"), field);
  }
  assert.deepEqual(v({ ...SETTINGS, field: "toStringy" }), []);
});

test("a percent-encoded dot segment in the template is refused", () => {
  const v = linkTemplateBlock.validate;
  for (const path of ["/%2e%2e/{x}", "/a/%2E./{x}", "/%2e/{x}", "/a/.%2e/{x}", "/a/%2E%2E?q={x}", "/a/%252e%252e/{x}"]) {
    const found = v({ ...SETTINGS, template: `https://www.sec.gov${path}` });
    assert.ok(found.includes("template"), path);
  }
  assert.ok(linkTemplateBlock.validate({ ...SETTINGS, template: "https://www.sec.gov/a/%zz/{x}" }).includes("template"), "bad escape");
  assert.deepEqual(v({ ...SETTINGS, template: "https://www.sec.gov/a%20b/{x}" }), []);
});

test("a stored template with an encoded dot segment builds nothing", async () => {
  const out = await run({ ...SETTINGS, template: "https://www.sec.gov/%2e%2e/{accessionNumber}" }, [FILING]);
  assert.equal(out.items[0].filing_url, undefined);
});

test("a recipe holds at most two link_template blocks", () => {
  const block = (id) => ({ id, type: "link_template", settings: SETTINGS });
  assert.deepEqual(validateRecipe({ blocks: [block("a"), block("b")] }), []);
  const errors = validateRecipe({ blocks: [block("a"), block("b"), block("c"), block("d")] });
  assert.deepEqual(errors, ["blocks[2].link_template_limit", "blocks[3].link_template_limit"]);
  // other block types between them do not matter
  const spaced = validateRecipe({ blocks: [block("a"), { id: "f", type: "filter", settings: { field: "x", op: "exists" } }, block("b"), block("c")] });
  assert.deepEqual(spaced, ["blocks[3].link_template_limit"]);
});

test("normalizeAllowedLinks tells its caller when it truncated at the cap", () => {
  const many = Array.from({ length: MAX_ALLOWED_LINKS + 3 }, (_, i) => `https://www.sec.gov/a/${i}`);
  let calls = 0;
  assert.equal(normalizeAllowedLinks(many, () => { calls += 1; }).length, MAX_ALLOWED_LINKS);
  assert.equal(calls, 1);
  const exact = many.slice(0, MAX_ALLOWED_LINKS);
  normalizeAllowedLinks([...exact, exact[0], "not a url"], () => { calls += 1; });
  assert.equal(calls, 1, "duplicates and junk past the cap are not a truncation");
});

/* ------------------------------------------------------------------ dot segments built by substitution */

test("a dot segment assembled from parts of the template and values gets no link", async () => {
  const cases = [
    ["https://www.sec.gov/{a}./x", { a: "." }],
    ["https://www.sec.gov/{a}{b}/x", { a: ".", b: "." }],
    ["https://www.sec.gov/.{a}/x", { a: "." }],
    ["https://www.sec.gov/{a}{b}/x", { a: "%2e", b: "%2e" }],
    ["https://www.sec.gov/{a}/x", { a: "%2e" }],
    ["https://www.sec.gov/{a}{b}/x", { a: "%252e", b: "." }],
    ["https://www.sec.gov/{a}/x", { a: "%252e" }],
    ["https://www.sec.gov/{a}./x", { a: "%2e" }],
    ["https://www.sec.gov/ok/{a}./x", { a: "." }],
  ];
  for (const [template, item] of cases) {
    const out = await run({ field: "u", template }, [item]);
    assert.equal(out.items[0].u, undefined, `${template} ${JSON.stringify(item)}`);
    assert.ok(codes(out).includes("link_value_invalid"), `${template} ${JSON.stringify(item)}`);
  }
});

test("a dot inside a longer segment still builds a link", async () => {
  const out = await run({ field: "u", template: "https://www.sec.gov/a/{a}.htm" }, [{ a: "nvda-2024" }]);
  assert.equal(out.items[0].u, "https://www.sec.gov/a/nvda-2024.htm");
  const q = await run({ field: "u", template: "https://www.sec.gov/s?q={a}" }, [{ a: ".." }]);
  assert.equal(q.items[0].u, undefined, "a lone .. value is still refused");
});
