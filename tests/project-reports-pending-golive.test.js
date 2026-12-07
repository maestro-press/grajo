/**
 * The Reports page's pending section (backlog 115): a LIVE report with a saved change waiting shows what
 * is waiting above its controls, can approve a source, and can go live from the page itself.
 *
 * Three harnesses in one file:
 *   - the real read (dashboard/panels/project-reports/data.js) over a scratch CROW_DATA_DIR and a scratch
 *     CROW_HOME with real report rows, real recipe revisions and a real keychain key, so `isLive`,
 *     `listDraftSources`, `verifySourceApproval` and the report card's own view (`reports/card-view.js`)
 *     all run through their production paths;
 *   - the page markup (html.js) rendered from those reads, and from views this file builds by hand for
 *     the shapes a database row cannot easily carry (a block id that looks like markup, a truncated
 *     source, a current preview);
 *   - the page's own client (client.js) in linkedom + node:vm with fetch stubbed, as
 *     tests/project-reports-panel.test.js does, for the approve-source tap.
 *
 * Nothing here touches ~/.crow, and no request leaves this machine.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const dir = mkdtempSync(join(tmpdir(), "project-reports-pending-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
process.env.CROW_HOME = HOME;
mkdirSync(HOME, { recursive: true });
delete process.env.CROW_DB_PATH;
delete process.env.CROW_SERVICES_UI;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.PIBOT_PI_CLI = "/nonexistent/pi-never-spawned-by-this-file.js";
writeFileSync(join(dir, "instance-id"), "instance-project-reports-pending");
writeFileSync(join(HOME, "installed.json"), JSON.stringify([]));
const REPO = new URL("..", import.meta.url).pathname;

const PROJECT = { id: 1, slug: "garden", name: "Garden" };

/** A live report whose saved recipe is ahead of the revision it sends: one source waits for an OK. */
const LIVE_AHEAD = "rpt-0000000000000001";
/** A live report at its live revision, whose one source the owner already approved: nothing waits. */
const LIVE_CURRENT = "rpt-0000000000000002";
/** A live report whose waiting source is too large for the card to carry: no approve button on it. */
const TRUNCATED = "rpt-0000000000000003";
const SENDER_ACCOUNT = "ma-0000000000000001";
const SENDER_ADDRESS = "hello@example.com";
const PREVIEW_RUN = "rrn-0000000000000001";

/** The value printed in FULL on the page: far past the recipe section's own 120-character cut. */
const LONG_LABEL = `full-length-${"a".repeat(200)}-end`;
/** The live revision's source, and the head revision's (a different URL and a long label). */
const LIVE_BLOCK = { id: "feed", type: "rss", settings: { url: "https://example.com/live.xml" } };
const HEAD_BLOCK = {
  id: "feed",
  type: "rss",
  settings: { url: "https://example.com/items.xml", label: LONG_LABEL, maxItems: 5 },
};
const CURRENT_BLOCK = { id: "feed", type: "rss", settings: { url: "https://example.com/items.xml" } };
const BIG_BLOCK = {
  id: "feed",
  type: "rss",
  settings: { url: "https://example.com/big.xml", note: "z".repeat(20000) },
};

let HEAD_HASH = "";

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  // The keychain key a source approval (and its verification) is sealed under.
  const { createKeychainKey } = await import("../servers/gateway/keychain/key.js");
  createKeychainKey();
  const { createDbClient } = await import("../servers/db.js");
  const { canonicalJson, recipeHash, sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
  const { blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
  const { approveSource, settingsHashOf } = await import("../servers/gateway/reports/source-approvals.js");
  const { buildApprovalsDeps } = await import("../servers/gateway/reports/approvals-deps.js");
  const db = createDbClient();
  try {
    await db.execute({
      sql: "INSERT INTO project_spaces (id, slug, name, type, status, archived_at) VALUES (?, ?, ?, 'general', 'active', NULL)",
      args: [PROJECT.id, PROJECT.slug, PROJECT.name],
    });
    await db.execute({
      sql: `INSERT INTO mail_accounts (id, address, label, provider, imap_host, imap_port, smtp_host, smtp_port, created_at, updated_at)
            VALUES (?, ?, 'main', 'other', 'imap.example.com', 993, 'smtp.example.com', 465, 1, 1)`,
      args: [SENDER_ACCOUNT, SENDER_ADDRESS],
    });

    /** One saved revision row, exactly as `saveRecipe` writes it. */
    const revision = (reportId, rev, recipe) => db.execute({
      sql: `INSERT INTO report_recipe_revisions (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
            VALUES (?, ?, ?, ?, ?, 'owner', 1)`,
      args: [reportId, rev, canonicalJson(recipe), recipeHash(recipe), sourcesHash(recipe, blockRegistry)],
    });

    /** One report row at `headRecipe` / `headRev`, its approval at `liveRev` (null when never live). */
    const report = (id, status, headRecipe, headRev, liveRev) => db.execute({
      sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, status, recipe_json, recipe_rev,
              recipe_hash, sources_hash, live_rev, delivery_mode, comment_tier_default, comment_visibility,
              ai_commentary, pause_reason, sender_account_id, created_at, updated_at)
            VALUES (?, ?, 'owner', 'casa', ?, ?, ?, ?, ?, ?, ?, 'email_link', 'c', 'own', 0, NULL, ?, 1, 1)`,
      args: [
        id, PROJECT.id, `Report ${id.slice(-1)}`, status, canonicalJson(headRecipe), headRev,
        recipeHash(headRecipe), sourcesHash(headRecipe, blockRegistry), liveRev, SENDER_ACCOUNT,
      ],
    });

    // A live report two revisions in: rev 1 is what it sends, rev 2 (the head) has a changed source.
    await revision(LIVE_AHEAD, 1, { blocks: [LIVE_BLOCK] });
    await revision(LIVE_AHEAD, 2, { blocks: [HEAD_BLOCK] });
    await report(LIVE_AHEAD, "live", { blocks: [HEAD_BLOCK] }, 2, 1);
    HEAD_HASH = settingsHashOf(HEAD_BLOCK);

    // A live report at its live revision, whose one source the owner has already approved.
    await revision(LIVE_CURRENT, 1, { blocks: [CURRENT_BLOCK] });
    await report(LIVE_CURRENT, "live", { blocks: [CURRENT_BLOCK] }, 1, 1);
    await approveSource(db, buildApprovalsDeps(), {
      reportId: LIVE_CURRENT,
      blockId: "feed",
      expectedSettingsHash: settingsHashOf(CURRENT_BLOCK),
      actor: { kind: "owner" },
    });

    // A live report whose waiting source's settings are past the card's 16 KB bound.
    await revision(TRUNCATED, 1, { blocks: [] });
    await revision(TRUNCATED, 2, { blocks: [BIG_BLOCK] });
    await report(TRUNCATED, "live", { blocks: [BIG_BLOCK] }, 2, 1);
  } finally {
    db.close();
  }
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** One report's page as the real read then the real markup draws it. */
async function pageFor(reportId, { viewer = "owner", lang = "en" } = {}) {
  const { loadReportPage } = await import("../servers/gateway/dashboard/panels/project-reports/data.js");
  const { projectReportPageHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");
  const { createDbClient } = await import("../servers/db.js");
  const db = createDbClient();
  try {
    const view = await loadReportPage(db, { project: PROJECT, reportId, viewer, lang });
    assert.ok(view, `${reportId}: the page data is there`);
    return { view, html: projectReportPageHtml(view, lang) };
  } finally {
    db.close();
  }
}

/** The markup of the pending section alone, or "" when the page carries none. */
function pendingSectionOf(html) {
  const start = html.indexOf('<section class="rp-section rp-pending">');
  if (start < 0) return "";
  return html.slice(start, html.indexOf("</section>", start) + "</section>".length);
}

/** The approve-source buttons of one page, as their attributes. */
function approveButtonsOf(html) {
  return [...html.matchAll(/<button[^>]*data-rp-action="approve-source"[^>]*>[^<]*<\/button>/g)].map((match) => ({
    tag: match[0],
    report: (match[0].match(/data-rp-report="([^"]*)"/) || [])[1],
    block: (match[0].match(/data-rp-block="([^"]*)"/) || [])[1],
    hash: (match[0].match(/data-rp-hash="([^"]*)"/) || [])[1],
  }));
}

/* ------------------------------------------------------------------------ the owner page */

test("a live report with a saved change shows it above the controls, with its settings and both taps", async () => {
  const { view, html } = await pageFor(LIVE_AHEAD);
  const pending = view.report.pending;
  assert.ok(pending, "the read says something is waiting");
  assert.equal(pending.sources.length, 1, "the one source the card lists");
  assert.equal(pending.sources[0].blockId, "feed");
  assert.equal(pending.sources[0].type, "rss");
  assert.equal(pending.sources[0].settingsHash, HEAD_HASH, "the card's own settings hash");
  assert.equal(pending.sources[0].truncated, false);
  // The settings in FULL, in the card's own `key: value` flattening: the order the stored (canonical)
  // settings object carries them in, a number as its own text, never a shortened value.
  assert.deepEqual(pending.sources[0].settings, [
    { key: "label", value: LONG_LABEL },
    { key: "maxItems", value: "5" },
    { key: "url", value: "https://example.com/items.xml" },
  ]);

  const section = pendingSectionOf(html);
  assert.ok(section, "the pending section is on the page");
  // The line, with the words of the page's own language, and the live region it is.
  assert.match(section, /<p class="rp-line" role="status">Saved changes are waiting to go live\. Until you approve them, this report keeps sending the last version you approved\.<\/p>/);
  // The heading, and each source's block id and type as text.
  assert.match(section, />Sources</);
  assert.match(section, /<span class="rp-block-id">feed<\/span>/);
  assert.match(section, /<span class="rp-block-type">rss<\/span>/);
  // The settings printed IN FULL: the 200-character label is not cut anywhere.
  assert.ok(section.includes(LONG_LABEL), "the long setting value is on the page whole");
  assert.match(section, /<span class="rp-setting-key">url<\/span>: https:\/\/example\.com\/items\.xml/);
  assert.match(section, /<span class="rp-setting-key">maxItems<\/span>: 5/);
  // The approve-source button carries the block and the exact hash the same card view read.
  const [button] = approveButtonsOf(section);
  assert.ok(button, "an Approve source button is there");
  assert.equal(button.report, LIVE_AHEAD);
  assert.equal(button.block, "feed");
  assert.equal(button.hash, HEAD_HASH, "the exact settingsHash, escaped into the attribute");
  assert.match(button.tag, />Approve source</);
  // No current preview: the card's own line says which tap comes first.
  assert.ok(section.includes("Preview first to check this report."));
  // And the go-live the live report could not offer before, beside Preview, inside the controls row.
  const controls = html.slice(html.indexOf('<section class="rp-section rp-controls"'));
  assert.match(controls, new RegExp(`data-rp-action="go-live" data-rp-report="${LIVE_AHEAD}"\\s*data-rp-sender="${SENDER_ACCOUNT}"`));
  assert.match(controls, />Approve and go live</);
  assert.ok(controls.indexOf('data-rp-action="preview"') < controls.indexOf('data-rp-action="go-live"'),
    "the go-live sits after Preview");
  // The section sits ABOVE the controls.
  assert.ok(html.indexOf('rp-section rp-pending') > 0);
  assert.ok(html.indexOf('rp-section rp-pending') < html.indexOf('rp-section rp-controls'),
    "the pending section is above the controls");
});

test("a live report at its live revision with every source approved shows none of it, and no go-live", async () => {
  const { view, html } = await pageFor(LIVE_CURRENT);
  assert.equal(view.report.pending, null, "nothing waits");
  assert.ok(!html.includes("rp-pending"), "no pending section");
  assert.ok(!html.includes("Saved changes are waiting to go live."), "no pending line");
  assert.ok(!html.includes("approve-source"), "no approve-source button");
  assert.ok(!html.includes("Preview first to check this report."), "and no preview-first line");
  assert.ok(!html.includes('data-rp-action="go-live"'), "a live, up-to-date report offers no go-live");
  // What a live report's controls always carried is still there.
  assert.match(html, new RegExp(`data-rp-action="pause" data-rp-report="${LIVE_CURRENT}"`));
  assert.match(html, /data-rp-action="preview"/);
});

test("a source too large for the card shows its too-large line and no approve button", async () => {
  const { view, html } = await pageFor(TRUNCATED);
  assert.ok(view.report.pending, "something is waiting");
  assert.equal(view.report.pending.sources[0].truncated, true, "the card says it could not carry it");
  assert.deepEqual(view.report.pending.sources[0].settings, [], "and its settings are the marker, not the block's");
  const section = pendingSectionOf(html);
  assert.ok(section.includes("Too large to show."), "the card's own too-large string");
  assert.equal(approveButtonsOf(section).length, 0, "a source too large to show is not one to approve unseen");
  assert.ok(!section.includes("z".repeat(100)), "and none of its settings are printed");
  assert.match(section, /Saved changes are waiting to go live\./);
});

test("a member's page carries no pending section, no source and no go-live", async () => {
  const { view, html } = await pageFor(LIVE_AHEAD, { viewer: "member" });
  assert.equal(Object.hasOwn(view.report, "pending"), false, "the reduced read has no pending key at all");
  assert.ok(!html.includes("rp-pending"), "no pending section");
  assert.ok(!html.includes("Saved changes are waiting to go live."), "no line");
  assert.ok(!html.includes("approve-source"), "no approve-source button");
  assert.ok(!html.includes('data-rp-action="go-live"'), "no go-live");
  assert.ok(!html.includes("https://example.com/items.xml"), "no source settings");
  assert.ok(!html.includes("Sources"), "no sources heading");
  assert.ok(!html.includes("<button"), "and no button of any kind");
});

test("the Spanish page says the pending line in Spanish", async () => {
  const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
  const { html } = await pageFor(LIVE_AHEAD, { lang: "es" });
  const section = pendingSectionOf(html);
  assert.ok(section.includes(t("projectReports.pendingChange", "es")), "the ES sentence");
  assert.ok(section.includes("Hay cambios guardados esperando publicarse."));
  assert.match(section, />Fuentes</, "the sources heading is Spanish too");
  assert.match(section, />Aprobar fuente</);
  assert.ok(!section.includes("Saved changes are waiting"), "and no English line beside it");
});

test("the pending line is the exact wording, in both languages", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  assert.deepEqual(translations["projectReports.pendingChange"], {
    en: "Saved changes are waiting to go live. Until you approve them, this report keeps sending the last version you approved.",
    es: "Hay cambios guardados esperando publicarse. Hasta que los apruebes, este informe sigue enviando la última versión que aprobaste.",
  });
});

/* ---------------------------------------------------------- markup from a built view */

const { projectReportPageHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");

/** The owner's live report page, from a view this file can shape freely. */
function livePage(over = {}, lang = "en") {
  return projectReportPageHtml({
    project: PROJECT,
    owner: true,
    report: {
      id: LIVE_AHEAD, title: "Weekly listings", status: "live", live: true, pauseReason: null,
      nextRunText: null, schedule: null, deliveryMode: "email_link", commentTierDefault: "c",
      commentVisibility: "own", commentWindowRuns: 4, aiCommentary: false, recipe: [], sender: null,
      senderAccountId: "", recipients: [], steps: [], hosts: [], preview: null, runs: [],
      pending: {
        sources: [{
          blockId: "feed", type: "rss", settingsHash: "a".repeat(64), truncated: false,
          settings: [{ key: "url", value: "https://example.com/items.xml" }],
        }],
        previewCurrent: false,
      },
      ...over,
    },
  }, lang);
}

test("a block id and a setting value that look like markup are escaped text", () => {
  const html = livePage({
    pending: {
      sources: [{
        blockId: "<script>alert(1)</script>",
        type: "<b>rss</b>",
        settingsHash: "b".repeat(64),
        truncated: false,
        settings: [{ key: "<i>url</i>", value: "<script>alert(2)</script>" }],
      }],
      previewCurrent: true,
    },
  });
  assert.ok(!html.includes("<script>alert"), "no markup from a block id or a setting");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "the block id is escaped");
  assert.ok(html.includes("&lt;script&gt;alert(2)&lt;/script&gt;"), "the setting value is escaped");
  assert.ok(html.includes("&lt;b&gt;rss&lt;/b&gt;"), "the type is escaped");
  assert.ok(html.includes("&lt;i&gt;url&lt;/i&gt;"), "the setting key is escaped");
  assert.ok(!html.includes("<b>rss</b>"));
});

test("a current preview drops the preview-first line, and no source drops the heading", () => {
  const withPreview = livePage({ pending: {
    sources: [{
      blockId: "feed", type: "rss", settingsHash: "c".repeat(64), truncated: false, settings: [],
    }],
    previewCurrent: true,
  } });
  assert.ok(!withPreview.includes("Preview first to check this report."), "a current preview needs no line");
  assert.ok(pendingSectionOf(withPreview).includes("Saved changes are waiting"), "the line is still there");

  // Only the recipe is ahead: nothing to list, so no empty Sources heading, but the line and go-live stay.
  const revisionOnly = livePage({ pending: { sources: [], previewCurrent: false } });
  const section = pendingSectionOf(revisionOnly);
  assert.ok(section.includes("Saved changes are waiting"), "the line");
  assert.ok(!section.includes(">Sources<"), "no empty heading");
  assert.ok(!section.includes("approve-source"), "no button");
  assert.match(revisionOnly, /data-rp-action="go-live"/);
});

test("a draft and a paused report keep the controls they always had", () => {
  const draft = livePage({ status: "draft", live: false, pending: null });
  assert.match(draft, /data-rp-action="go-live"/, "a draft still offers the go-live");
  assert.ok(!draft.includes("rp-pending"), "and no pending section");

  // Paused with a reason: the banner's own button, never a second go-live in the controls.
  const paused = livePage({ status: "paused", live: false, pauseReason: "The recipe changed.", pending: null });
  assert.ok(!paused.includes("rp-pending"), "a paused report with nothing waiting shows no section");
  assert.match(paused, /data-rp-action="go-live"/, "the banner's Check and go live again");
  assert.equal((paused.match(/data-rp-action="go-live"/g) || []).length, 1, "one go-live, not two");
});

/* ----------------------------------------------------------------------------- the client */

const CLIENT_HTML = (await import("../servers/gateway/dashboard/panels/project-reports/client.js")).projectReportsClientJs();
const CLIENT_DATA_SCRIPT = (await import("../servers/gateway/dashboard/panels/project-reports/client.js")).projectReportsDataScript;
const CLIENT_JS = CLIENT_HTML.slice(CLIENT_HTML.indexOf("<script>") + "<script>".length, CLIENT_HTML.lastIndexOf("</script>"));

function boot({ html, fetchImpl }) {
  const { window, document } = parseHTML(`<html><body class="shell"><main>${html}</main></body></html>`);
  const calls = [];
  let reloads = 0;
  const location = { href: "https://crow.example.ts.net/dashboard", reload() { reloads++; } };
  window.location = location;
  window.crowCsrf = () => "csrf-abc";
  const fetchStub = (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body ?? null });
    const answer = fetchImpl ? fetchImpl(String(url), init) : { status: 200, body: { ok: true } };
    return Promise.resolve({
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      json: () => Promise.resolve(answer.body),
    });
  };
  const ctx = vm.createContext({
    window, document, location, fetch: fetchStub, URL, console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(CLIENT_JS, ctx);
  const click = (el) => el.dispatchEvent(new window.Event("click", { bubbles: true }));
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  return { window, document, click, settle, calls, reloads: () => reloads };
}

/** The owner's live pending page, booted with its data block and client. */
function pendingBoot(fetchImpl) {
  const view = {
    project: PROJECT,
    owner: true,
    report: {
      id: LIVE_AHEAD, title: "Weekly listings", status: "live", live: true, pauseReason: null,
      nextRunText: null, schedule: null, deliveryMode: "email_link", commentTierDefault: "c",
      commentVisibility: "own", commentWindowRuns: 4, aiCommentary: false, recipe: [], sender: null,
      senderAccountId: SENDER_ACCOUNT, recipients: [], steps: [], hosts: [],
      preview: { runId: PREVIEW_RUN }, runs: [],
      pending: {
        sources: [{
          blockId: "feed", type: "rss", settingsHash: HEAD_HASH, truncated: false,
          settings: [{ key: "url", value: "https://example.com/items.xml" }],
        }],
        previewCurrent: true,
      },
    },
  };
  return boot({ html: projectReportPageHtml(view, "en") + CLIENT_DATA_SCRIPT(view, "en"), fetchImpl });
}

test("approve source posts the block and the exact settings hash, then re-renders the page", async () => {
  const s = pendingBoot(() => ({ status: 200, body: { ok: true } }));
  const btn = s.document.querySelector('[data-rp-action="approve-source"]');
  assert.ok(btn, "the Approve source button is on the page");
  assert.equal(btn.textContent, "Approve source");
  s.click(btn);
  await s.settle();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].method, "POST");
  assert.equal(s.calls[0].url, `/dashboard/api/reports/${LIVE_AHEAD}/sources/feed/approve`);
  assert.equal(s.calls[0].headers["X-Crow-Csrf"], "csrf-abc");
  assert.equal(s.calls[0].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(s.calls[0].body), { settingsHash: HEAD_HASH },
    "the hash the page showed, from the same card view");
  assert.equal(s.reloads(), 1, "an approval that landed re-renders the page");
});

test("a go-live on a live pending report posts the page's preview and sender", async () => {
  const s = pendingBoot(() => ({ status: 200, body: { report: {} } }));
  const btn = s.document.querySelector(`[data-rp-action="go-live"][data-rp-report="${LIVE_AHEAD}"]`);
  assert.ok(btn, "the live report's go-live is beside Preview");
  s.click(btn);
  await s.settle();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].url, `/dashboard/api/reports/${LIVE_AHEAD}/go-live`);
  assert.deepEqual(JSON.parse(s.calls[0].body), {
    previewRunId: PREVIEW_RUN,
    expectedSenderAccountId: SENDER_ACCOUNT,
  });
  assert.equal(s.reloads(), 1);
});

test("an approve-source refused because the source moved shows the API's sentence", async () => {
  const sentence = "That source changed while this request was in flight. Try again.";
  const s = pendingBoot(() => ({ status: 409, body: { error: "source_changed", message: sentence } }));
  s.click(s.document.querySelector('[data-rp-action="approve-source"]'));
  await s.settle();
  assert.equal(s.document.querySelector("[data-rp-status]").textContent, sentence);
  assert.equal(s.reloads(), 0, "a refusal keeps the page");
});

test("the client carries the approve-source handler, no backtick and no dollar-brace", () => {
  const src = readFileSync(join(REPO, "servers/gateway/dashboard/panels/project-reports/client.js"), "utf8");
  assert.ok(!src.includes("`"), "the client's own file carries no backtick");
  assert.ok(!CLIENT_HTML.includes("`"), "nor does the script it emits");
  assert.ok(!CLIENT_JS.includes("${"), "no dollar-brace sequence either");
  assert.ok(CLIENT_JS.includes('"approve-source"'), "the click handler knows the action");
  assert.ok(CLIENT_JS.includes('"/sources/"'), "and posts to the source's own route");
  assert.ok(CLIENT_JS.includes('data-rp-hash'), "with the hash the page carried");
});