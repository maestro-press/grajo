// Report item anchors (lab digests C1): an item with an `id` gets a stable anchor token, the cards and
// table blocks list it, the document stores it, the run page renders it as an `id` target, and a tier c
// email links to it. Harness: a scratch crow.db for the run page's reads (CROW_DATA_DIR under a temp dir),
// everything else is pure functions.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "report-item-anchors-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const { createDbClient } = await import("../servers/db.js");
const { itemAnchorToken, readItemAnchors, ANCHOR_ID_MAX } = await import("../servers/gateway/reports/item-anchors.js");
const { BLOCKS } = await import("../servers/gateway/reports/blocks/index.js");
const cardsBlock = BLOCKS.cards;
const tableBlock = BLOCKS.table;
const { assembleDocument } = await import("../servers/gateway/reports/document.js");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");
const { neutralizeLinks } = await import("../servers/gateway/reports/email/neutralize-links.js");
const { linkFor } = await import("../servers/gateway/reports/links.js");
const { reportRunHtml } = await import("../servers/gateway/dashboard/panels/report-run/html.js");
const panel = (await import("../servers/gateway/dashboard/panels/report-run.js")).default;
const { initArtifactsTables } = await import("../bundles/artifacts/server/init-tables.js");

const open = [];
let copied = 0;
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
async function freshDb() {
  const dir = join(root, "t" + (++copied));
  mkdirSync(dir);
  copyFileSync(MASTER, join(dir, "crow.db"));
  const db = createDbClient(join(dir, "crow.db"));
  open.push(db);
  return db;
}

const ITEMS = [
  { id: "kev:host-a:pkg:CVE-2026-0001", title: "Kernel flaw", severity: "high" },
  { title: "No id here", severity: "info" },
  { id: 42, title: "Numeric id", severity: "medium" },
];

function present(block, settings, items) {
  return block.run({ block: { settings }, blockId: "b1" }, { items, sections: [] });
}

/* ----------------------------------------------------------------- the token rule */

test("a plain id keeps its characters; anything else is escaped as _XX, injectively", () => {
  assert.equal(itemAnchorToken("kev:host-a:pkg:CVE-1.2"), "item-kev:host-a:pkg:CVE-1.2");
  assert.equal(itemAnchorToken(42), "item-42");
  assert.equal(itemAnchorToken("a b"), "item-a_20b");
  assert.equal(itemAnchorToken("a_b"), "item-a_5Fb", "an underscore is always an escape");
  assert.notEqual(itemAnchorToken("a_20b"), itemAnchorToken("a b"));
  assert.equal(itemAnchorToken("é"), "item-_C3_A9");
  for (const bad of ["", "   ", null, undefined, 1.5, {}, [], true]) {
    assert.equal(itemAnchorToken(bad), null, `${JSON.stringify(bad)} is not an id`);
  }
});

test("a hostile id becomes an inert token of allowed characters only", () => {
  const hostile = `x" onmouseover="alert(1)"><script>alert(1)</script> '&`;
  const token = itemAnchorToken(hostile);
  assert.match(token, /^item-[A-Za-z0-9._:\-_]+$/);
  assert.ok(!/["'<>& ]/.test(token));
  assert.deepEqual(readItemAnchors([{ anchor: token, label: "ok" }]).map((a) => a.anchor), [token]);
});

test("a very long id is bounded and stays distinct", () => {
  const a = itemAnchorToken("a".repeat(5000));
  const b = itemAnchorToken("a".repeat(5000) + "b");
  assert.ok(a.length <= "item-".length + ANCHOR_ID_MAX);
  assert.notEqual(a, b);
  assert.equal(a, itemAnchorToken("a".repeat(5000)), "stable");
  const quotes = itemAnchorToken('"'.repeat(500));
  assert.ok(quotes.length <= "item-".length + ANCHOR_ID_MAX);
  assert.match(quotes, /^item-(?:_22)+-[0-9a-f]{12}$/, "cut on an escape boundary");
});

test("readItemAnchors drops anything that is not a well-formed token", () => {
  const out = readItemAnchors([
    { anchor: "item-ok", label: "fine" },
    { anchor: "item-ok", label: "duplicate" },
    { anchor: 'item-x"y', label: "quote" },
    { anchor: "item-a b", label: "space" },
    { anchor: "item-%41", label: "percent" },
    { anchor: "item-_ZZ", label: "bad escape" },
    { anchor: "other", label: "no prefix" },
    { anchor: "item-", label: "empty" },
    { anchor: `item-${"a".repeat(400)}`, label: "long" },
    null, 3, "x",
  ]);
  assert.deepEqual(out.map((a) => a.anchor), ["item-ok"]);
  assert.deepEqual(readItemAnchors("nope"), []);
});

/* ----------------------------------------------------------- blocks and the document */

test("cards and table list anchors only for rows with an id, labelled by the first field", () => {
  const cards = present(cardsBlock, { fields: ["title", "severity"] }, ITEMS).sections[0];
  assert.deepEqual(cards.anchors.map((a) => a.label), ["Kernel flaw", "Numeric id"]);
  assert.equal(cards.anchors[1].anchor, "item-42");
  const table = present(tableBlock, { columns: ["title", "severity"] }, ITEMS).sections[0];
  assert.deepEqual(table.anchors.map((a) => a.anchor), ["item-kev:host-a:pkg:CVE-2026-0001", "item-42"]);
  const none = present(cardsBlock, { fields: ["title"] }, [{ title: "a" }]).sections[0];
  assert.equal(Object.hasOwn(none, "anchors"), false, "no id, no anchors key");
});

test("only the rows a block SHOWS are anchored", () => {
  const out = present(cardsBlock, { fields: ["title"], maxRows: 1 }, ITEMS).sections[0];
  assert.deepEqual(out.anchors.map((a) => a.anchor), ["item-kev:host-a:pkg:CVE-2026-0001"]);
});

test("the document keeps the first anchor of each token and the markdown is unchanged by it", () => {
  const cards = present(cardsBlock, { fields: ["title"] }, ITEMS).sections[0];
  const table = present(tableBlock, { columns: ["title"] }, ITEMS).sections[0];
  const text = { type: "text", markdown: "Hello", anchors: [{ anchor: "item-smuggled", label: "x" }] };
  const out = assembleDocument({ sections: [text, cards, table], items: ITEMS });
  assert.deepEqual(out.source.itemAnchors.map((a) => a.anchor), ["item-kev:host-a:pkg:CVE-2026-0001", "item-42"]);
  assert.ok(!out.source.markdown.includes("item-"), "no anchor text leaks into the markdown");
  const bare = assembleDocument({ sections: [present(cardsBlock, { fields: ["title"] }, [{ title: "a" }]).sections[0]], items: [{ title: "a" }] });
  assert.equal(Object.hasOwn(bare.source, "itemAnchors"), false);
});


/* ------------------------------------------------------------------- the run page */

function viewOf(itemAnchors) {
  return {
    project: { slug: "garden" }, report: { title: "T" }, run: { status: "ok", errorText: null },
    version: { n: 1, markdown: "- a", itemAnchors }, links: [], moreLinks: 0,
  };
}

test("the run page renders an id target per anchor, escaped, and none without anchors", () => {
  const html = reportRunHtml(viewOf([
    { anchor: "item-kev:a", label: `<img src=x onerror=alert(1)> "quoted"` },
    { anchor: "item-42", label: "Numeric" },
  ]));
  assert.match(html, /<li class="rr-item" id="item-kev:a">&lt;img src=x onerror=alert\(1\)&gt; &quot;quoted&quot;<\/li>/);
  assert.match(html, /id="item-42"/);
  assert.ok(!html.includes("<img src=x"));
  assert.ok(!reportRunHtml(viewOf([])).includes('class="rr-item"'));
});

test("a hostile stored anchor never reaches an attribute", async () => {
  const db = await freshDb();
  await db.execute({ sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'garden', 'Garden')", args: [] });
  await db.execute({ sql: "INSERT INTO reports (id, project_id, owner, bot_id, title, created_at, updated_at) VALUES ('rep-1', 1, 'owner', 'bot-1', 'Weekly', 1, 1)", args: [] });
  await db.execute({ sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at) VALUES ('run-1', 'rep-1', 'manual', 'owner', 'ok', 1)`, args: [] });
  await initArtifactsTables(db);
  await db.execute({ sql: "INSERT INTO artifacts (id, title, type, current_version) VALUES ('art-1', 'W', 'document', 1)", args: [] });
  const source = {
    markdown: "- one",
    itemAnchors: [{ anchor: 'item-x" autofocus onfocus="1', label: "bad" }, { anchor: "item-good", label: "Good one" }],
  };
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES ('art-1', 1, 'current', '[]', ?, 0, 'h', 'user')`, args: [JSON.stringify(source)],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES ('art-1', 1, 'rep-1', 'run-1', 'manual', '[]', 1)`, args: [],
  });
  const res = { statusCode: 200, headers: {}, status(c) { this.statusCode = c; return this; }, set() { return this; } };
  const html = await panel.handler(
    { method: "GET", params: { slug: "garden", id: "rep-1", runId: "run-1" }, query: {}, body: {}, headers: {} },
    res,
    { db, layout: ({ content }) => content, ownerCheck: async () => true },
  );
  assert.match(html, /id="item-good">Good one</);
  assert.ok(!html.includes("autofocus"), "the malformed token was dropped");
});

/* -------------------------------------------------------------------------- the email */

const ITEMS_HEADING = "Items in this report";
const RUN_URL = "https://crow.example/dashboard/project/lab/reports/rpt-1/runs/run-1";
const ANCHORS = [
  { anchor: "item-kev:host-a:pkg:CVE-2026-0001", label: "Kernel flaw" },
  { anchor: "item-42", label: "Numeric id" },
];
const DOC = { markdown: "- **title**: Kernel flaw\n- **title**: Numeric id", itemAnchors: ANCHORS };
const mail = (extra) => defaultLayout({
  report: { title: "Digest" }, run: { status: "ok" }, document: DOC, link: RUN_URL,
  deliveryMode: "email_full", tier: "c", itemAnchors: ANCHORS, ...extra,
});

test("a tier c mail links each anchored item to the run page, before the footer", () => {
  const out = mail({});
  for (const { anchor, label } of ANCHORS) {
    assert.ok(out.html.includes(`<a href="${RUN_URL}#${anchor}">${label}</a>`), `${anchor} in html`);
    assert.ok(out.text.includes(`- ${label}: ${RUN_URL}#${anchor}`), `${anchor} in text`);
  }
  assert.ok(out.text.endsWith(`${RUN_URL}`), "the footer is still last");
  assert.ok(out.html.indexOf("#item-42") < out.html.indexOf("Open this report"), "links come before the footer");
});

test("the item links also ride a `both` mail", () => {
  assert.ok(mail({ deliveryMode: "both" }).html.includes("#item-42"));
  assert.ok(!mail({ itemAnchors: undefined }).html.includes("#item-"), "no anchors given, no links");
});

test("tiers a and b, email_link, a failed run and a mail with no anchors get no item links", () => {
  for (const tier of ["a", "b", null]) {
    const out = mail({ tier });
    assert.ok(!out.html.includes("#item-") && !out.text.includes("#item-"), `tier ${tier}`);
  }
  assert.ok(!mail({ deliveryMode: "email_link" }).text.includes("#item-"));
  assert.ok(!mail({ run: { status: "failed", errorText: "boom" } }).text.includes("#item-"));
  assert.ok(!mail({ itemAnchors: [] }).text.includes("#item-"));
});

test("a hostile anchor or label cannot break out of the mail's markup, and a label's URL is neutralised", () => {
  const out = mail({
    itemAnchors: [
      { anchor: 'item-x"><script>', label: "bad token" },
      { anchor: "item-ok", label: `<b>x</b> see https://evil.example/p "q"` },
    ],
  });
  assert.ok(!out.html.includes("<script>") && !out.html.includes("<b>x</b>"));
  assert.ok(!out.html.includes("evil.example") && !out.text.includes("evil.example"));
  assert.ok(out.html.includes(`${RUN_URL}#item-ok`));
  assert.ok(!out.html.includes("bad token"));
});

test("a long list is capped with an honest closing line", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ anchor: `item-n${i}`, label: `Item ${i}` }));
  const out = mail({ itemAnchors: many });
  assert.ok(out.text.includes("#item-n49") && !out.text.includes("#item-n50"));
  assert.ok(out.text.includes("and 10 more in the full report"));
});

test("the item links use the same base as the run-page link, and neutralizeLinks keeps them", async () => {
  const db = await freshDb();
  await db.execute({ sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (1, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'lab', 'Lab')", args: [] });
  const link = await linkFor(db, {
    report: { id: "rpt-1", project_id: 1, delivery_mode: "email_link" },
    recipient: { kind: "owner" }, run: { id: "run-1" }, baseUrl: "https://crow.example",
  });
  assert.equal(link.kind, "dashboard");
  const out = mail({ link: link.url });
  assert.ok(out.html.includes(`${link.url}#item-42`));
  // Crow's own link, if it ever sits in untrusted text next to the run's allowed set, is kept as written.
  const target = `${link.url}#item-42`;
  assert.equal(neutralizeLinks(`See [it](${target}).`, [target]), `See [it](${target}).`);
});

/* ------------------------------------------------- private projects: the title list carries the links */

const PRIVATE_ITEMS = [
  { id: "kev:host-a:pkg:CVE-1", title: "OpenSSL RCE on host-a", severity: "critical", detail: "SECRET-DETAIL" },
  { title: "No id item", severity: "info" },
  { id: 7, title: `<b>x</b> see https://evil.example/p "q"`, severity: "high" },
];
const privateMail = (extra) => defaultLayout({
  report: { title: "Security: daily" }, run: { status: "ok" }, document: DOC, link: RUN_URL,
  deliveryMode: "email_link", tier: "c", private: true, privateItems: PRIVATE_ITEMS, ...extra,
});

test("a private email_link mail links each anchored title to the run page, and lists once", () => {
  const out = privateMail({});
  assert.ok(out.html.includes(`<strong>[critical]</strong> <a href="${RUN_URL}#item-kev:host-a:pkg:CVE-1">OpenSSL RCE on host-a</a>`));
  assert.ok(out.text.includes(`- [critical] OpenSSL RCE on host-a: ${RUN_URL}#item-kev:host-a:pkg:CVE-1`));
  assert.match(out.text, /^- \[info\] No id item$/m, "no id, no link");
  assert.ok(out.text.includes(`#item-7`));
  assert.ok(!out.text.includes("SECRET-DETAIL") && !out.html.includes("SECRET-DETAIL"));
  assert.ok(!out.html.includes(ITEMS_HEADING) && !out.text.includes(ITEMS_HEADING), "no second item list");
  assert.equal(out.text.split("#item-").length - 1, 2);
  assert.ok(out.text.endsWith(RUN_URL), "the footer stays last");
});

test("a hostile title in a private mail is still neutralised and cannot break the markup", () => {
  const out = privateMail({});
  assert.ok(!out.html.includes("<b>x</b>"));
  assert.ok(!out.html.includes("evil.example") && !out.text.includes("evil.example"));
  assert.ok(out.html.includes(`href="${RUN_URL}#item-7"`));
});

test("a non-private email_link mail lists no items at all", () => {
  const out = defaultLayout({
    report: { title: "T" }, run: { status: "ok" }, document: DOC, link: RUN_URL,
    deliveryMode: "email_link", tier: "c", itemAnchors: ANCHORS,
  });
  assert.ok(!out.html.includes("#item-") && !out.text.includes("#item-"));
  assert.ok(!out.text.includes("Kernel flaw"));
});

test("a private mail lists each item title exactly once, in both halves", () => {
  const count = (haystack, needle) => haystack.split(needle).length - 1;
  for (const items of [PRIVATE_ITEMS.slice(0, 2), [{ id: "a", title: "Only title", severity: "high" }]]) {
    const out = privateMail({ privateItems: items });
    for (const { title } of items) {
      assert.equal(count(out.html, title), 1, `html: ${title}`);
      assert.equal(count(out.text, title), 1, `text: ${title}`);
    }
    assert.equal(count(out.html, "<ul>"), 1, "one list in the html");
  }
});
