/**
 * The report builder on the Reports page (P2): the block cards, their controls, the save that carries the
 * revision it was built from, the pending-change review, the field-level errors, the Advanced JSON, and
 * the two rules the page keeps about what it renders (every value as text, status never by colour alone).
 *
 * Two harnesses, the same two the Reports page's other tests use:
 *   - the REAL read (`dashboard/panels/project-reports/data.js`) over a scratch CROW_DATA_DIR with real
 *     report rows, real recipe revisions and a real preview version, then the real markup (`html.js`);
 *   - the page's own client (`client.js`) in linkedom + node:vm with fetch stubbed, as
 *     tests/project-reports-panel.test.js does.
 *
 * A view this file builds by hand carries the one shape a database row cannot easily reach (a pending
 * change against a verified live seal), from the REAL field schema, so no card in this file is drawn from
 * a model the product does not produce.
 *
 * Nothing here touches ~/.crow, and no request leaves this machine.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const dir = mkdtempSync(join(tmpdir(), "reports-builder-page-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
process.env.CROW_HOME = HOME;
mkdirSync(HOME, { recursive: true });
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.PIBOT_PI_CLI = "/nonexistent/pi-never-spawned-by-this-file.js";
writeFileSync(join(dir, "instance-id"), "instance-reports-builder-page");
writeFileSync(join(HOME, "installed.json"), JSON.stringify([]));
const REPO = new URL("..", import.meta.url).pathname;

const { projectReportPageHtml, visibleText } = await import(
  "../servers/gateway/dashboard/panels/project-reports/html.js"
);
const { projectReportsClientJs, projectReportsDataScript } = await import(
  "../servers/gateway/dashboard/panels/project-reports/client.js"
);
const { projectReportsListHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");
const { builderCopy } = await import("../servers/gateway/dashboard/panels/project-reports/builder-copy.js");
const { blockSchema, formBlocks, advancedOnlyBlocks } = await import("../servers/gateway/reports/block-schema.js");

const PROJECT = { id: 1, slug: "garden", name: "Garden" };
/** A draft report whose recipe has every shape this page draws. */
const REPORT = "rpt-0000000000000011";
const PREVIEW_RUN = "rrn-0000000000000011";
const PREVIEW_ARTIFACT = "art-0000000000000011";

const FEED = { id: "feed", type: "http_json", settings: { url: "https://example.com/items.json", itemsPath: "items" } };
const NEWS = { id: "news", type: "rss", settings: { url: "https://example.com/feed.xml" } };
const SORT = { id: "sort1", type: "sort", settings: { field: "published", direction: "desc" } };
const TABLE = { id: "table1", type: "table", settings: { columns: ["title", "published"], heading: "Latest" } };
/** Advanced-only: no form may touch it, and a save must carry it through untouched. */
const CHART = { id: "chart1", type: "chart", settings: { spec: { mark: "bar", encoding: {} } } };
const RECIPE = { blocks: [FEED, NEWS, SORT, TABLE, CHART] };

/** The three group names, in the builder's own order. */
const GROUPS = Object.freeze(["data", "shape", "show"]);

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const { createDbClient } = await import("../servers/db.js");
  const { canonicalJson, recipeHash, sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
  const { blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
  const db = createDbClient();
  try {
    await db.execute({
      sql: "INSERT INTO project_spaces (id, slug, name, type, status, archived_at) VALUES (?, ?, ?, 'general', 'active', NULL)",
      args: [PROJECT.id, PROJECT.slug, PROJECT.name],
    });
    // The Artifacts extension's two tables: a preview's stored document is what the column suggestions
    // are read from, so the shapes this page reads are made here (the bundle may not be installed).
    await db.execute({
      sql: `CREATE TABLE IF NOT EXISTS artifact_versions (
              artifact_id TEXT NOT NULL, n INTEGER NOT NULL, state TEXT, files_json TEXT,
              source_json TEXT, size INTEGER, content_hash TEXT, made_by TEXT, made_by_bot TEXT,
              change_note TEXT, anchor_map_json TEXT, untrusted_input INTEGER, PRIMARY KEY (artifact_id, n))`,
      args: [],
    });
    await db.execute({
      sql: `CREATE TABLE IF NOT EXISTS report_versions (
              artifact_id TEXT NOT NULL, n INTEGER NOT NULL, report_id TEXT, run_id TEXT,
              "trigger" TEXT, allowed_links_json TEXT, created_at INTEGER, PRIMARY KEY (artifact_id, n))`,
      args: [],
    });
    const json = canonicalJson(RECIPE);
    await db.execute({
      sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, status, recipe_json, recipe_rev,
              recipe_hash, sources_hash, live_rev, delivery_mode, comment_tier_default, comment_visibility,
              ai_commentary, pause_reason, sender_account_id, created_at, updated_at)
            VALUES (?, ?, 'owner', 'casa', 'Weekly listings', 'draft', ?, 1, ?, ?, NULL, 'email_link', 'c', 'own',
              0, NULL, NULL, 1, 1)`,
      args: [REPORT, PROJECT.id, json, recipeHash(RECIPE), sourcesHash(RECIPE, blockRegistry)],
    });
    await db.execute({
      sql: `INSERT INTO report_recipe_revisions
              (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
            VALUES (?, 1, ?, ?, ?, 'owner', 1)`,
      args: [REPORT, json, recipeHash(RECIPE), sourcesHash(RECIPE, blockRegistry)],
    });
    // One finished preview of the head revision, whose document is a markdown table: its header cells are
    // the column names the builder offers.
    const markdown = "Latest\n\n| headline | price |\n| --- | --- |\n| one | 2 |\n";
    await db.execute({
      sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash,
              made_by, made_by_bot, untrusted_input) VALUES (?, 1, 'current', '[]', ?, 10, 'h', 'user', NULL, 1)`,
      args: [PREVIEW_ARTIFACT, JSON.stringify({ markdown })],
    });
    await db.execute({
      sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
            VALUES (?, 1, ?, ?, 'preview', '[]', 1)`,
      args: [PREVIEW_ARTIFACT, REPORT, PREVIEW_RUN],
    });
    await db.execute({
      sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, recipe_rev, created_at)
            VALUES (?, ?, 'preview', 'owner', 'ok', 1, 1)`,
      args: [PREVIEW_RUN, REPORT],
    });
  } finally {
    db.close();
  }
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The real page, from the real read. */
async function pageFor(reportId = REPORT, lang = "en") {
  const { loadReportPage } = await import("../servers/gateway/dashboard/panels/project-reports/data.js");
  const { createDbClient } = await import("../servers/db.js");
  const db = createDbClient();
  try {
    const view = await loadReportPage(db, { project: PROJECT, reportId, viewer: "owner", lang });
    assert.ok(view, `${reportId}: the page data is there`);
    return view;
  } finally {
    db.close();
  }
}

/** One report page view carrying the real builder model for `recipe`, and whatever the test overrides. */
async function viewWith(recipe, over = {}) {
  const schemas = {};
  for (const type of [...formBlocks(), ...advancedOnlyBlocks()]) {
    const schema = blockSchema(type);
    schemas[type] = {
      group: schema.group,
      advancedOnly: schema.advancedOnly,
      oneOf: schema.oneOf ? schema.oneOf.map((group) => [...group]) : null,
      fields: schema.fields,
    };
  }
  const groups = GROUPS.map((key) => ({
    key,
    types: formBlocks().filter((type) => blockSchema(type).group === key),
  }));
  const view = await pageFor();
  view.report.builder = {
    rev: 1,
    recipe,
    sealedRecipe: null,
    pending: null,
    fields: ["headline", "price", "published", "title"],
    schemas,
    groups,
    ...over,
  };
  return view;
}

/* -------------------------------------------------------------------- the client harness */

const CLIENT_HTML = projectReportsClientJs();
const CLIENT_JS = CLIENT_HTML.slice(CLIENT_HTML.indexOf("<script>") + "<script>".length, CLIENT_HTML.lastIndexOf("</script>"));
const DATA_SCRIPT = projectReportsDataScript;

function boot(view, { fetchImpl, lang = "en" } = {}) {
  const html = projectReportPageHtml(view, lang) + DATA_SCRIPT(view, lang);
  const { window, document } = parseHTML(`<html><body class="shell"><main>${html}</main></body></html>`);
  const calls = [];
  let reloads = 0;
  const location = { href: "https://crow.example.ts.net/dashboard/project/garden/reports", reload() { reloads++; } };
  window.location = location;
  window.crowCsrf = () => "csrf-abc";
  const fetchStub = (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body ?? null });
    const answer = fetchImpl ? fetchImpl(String(url), init) : { status: 200, body: { ok: true } };
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({
      status: answer.status,
      ok: answer.status >= 200 && answer.status < 300,
      json: () => (answer.body === undefined ? Promise.reject(new Error("no json")) : Promise.resolve(answer.body)),
    });
  };
  const ctx = vm.createContext({
    window, document, location, fetch: fetchStub, URL,
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(CLIENT_JS, ctx);
  const click = (el) => el.dispatchEvent(new window.Event("click", { bubbles: true }));
  const submit = (form) => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  const input = (el, value) => {
    el.value = value;
    el.dispatchEvent(new window.Event("input", { bubbles: true }));
    el.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return { window, document, click, submit, input, settle, calls, reloads: () => reloads };
}

/** Every card on the page, in run order, as the client drew them. */
function cardsOf(s) {
  return [...s.document.querySelectorAll("li[data-rp-b-card]")].map((card) => ({
    index: Number(card.getAttribute("data-rp-b-card")),
    type: card.getAttribute("data-rp-b-type"),
    id: card.getAttribute("data-rp-b-id"),
    readOnly: card.getAttribute("data-rp-b-readonly") === "1",
    text: card.textContent,
  }));
}

const savesOf = (s) => s.calls.filter((call) => call.method === "PUT" || call.method === "POST");

/* ------------------------------------------------------------------------ the cards */

test("the page draws one card per block, in the three groups and in run order", async () => {
  const view = await pageFor();
  const builder = view.report.builder;
  assert.ok(builder, "the owner's read carries a builder");
  assert.equal(builder.rev, 1);
  assert.deepEqual(builder.recipe, RECIPE, "the head recipe, whole and untouched");
  assert.equal(builder.sealedRecipe, null, "a draft has no sealed revision");
  assert.equal(builder.pending, null, "and nothing is waiting");

  const html = projectReportPageHtml(view, "en");
  for (const key of GROUPS) {
    assert.ok(html.includes(`data-rp-b-group="${key}"`), `the ${key} group is on the page`);
    assert.ok(html.includes(builderCopy(`reports.builder.group.${key}`, "en")), `the ${key} heading is its own key`);
  }
  // Data first, then shape, then show: the run order the groups stand for.
  assert.ok(html.indexOf('data-rp-b-type="rss"') < html.indexOf('data-rp-b-type="sort"'));
  assert.ok(html.indexOf('data-rp-b-type="sort"') < html.indexOf('data-rp-b-type="table"'));

  // The client renders the same cards from the same model.
  const s = boot(view);
  assert.ok(s.document.querySelector("[data-rp-b-summary]"), "the client drew the cards itself");
  const cards = [...s.document.querySelectorAll("li[data-rp-b-card]")].map((card) => ({
    type: card.getAttribute("data-rp-b-type"),
    id: card.getAttribute("data-rp-b-id"),
    readOnly: card.getAttribute("data-rp-b-readonly") === "1",
  }));
  assert.deepEqual(cards.map((card) => card.type), ["http_json", "rss", "sort", "table", "chart"]);
  assert.deepEqual(cards.map((card) => card.id), ["feed", "news", "sort1", "table1", "chart1"]);
  assert.equal(cards.at(-1).readOnly, true, "the chart is Advanced-only");
  for (const card of cards.slice(0, -1)) assert.equal(card.readOnly, false, `${card.type} is editable`);
  // "Add a block" per group, listing that group's form blocks and nothing else.
  const adds = [...s.document.querySelectorAll("[data-rp-b-add]")].map((btn) => btn.getAttribute("data-rp-b-add"));
  assert.ok(adds.includes("rss") && adds.includes("table"));
  assert.equal(adds.includes("chart"), true, "a chart is offered now: its plain settings are a form");
});

test("a block whose form has no inputs says what it does, not that it has nothing to set", async () => {
  const AI = { id: "ai1", type: "ai_commentary", settings: {} };
  const view = await viewWith({ blocks: [AI] });
  const cardText = builderCopy("reports.builder.cardText.ai_commentary", "en");
  const emptyForm = builderCopy("reports.builder.noFormFields", "en");
  const html = projectReportPageHtml(view, "en");
  assert.ok(html.includes(cardText), "the server-rendered card carries its own line");
  assert.equal(html.includes(emptyForm), false, "and never the empty-form line");
  const s = boot(view);
  const card = s.document.querySelector('li[data-rp-b-card][data-rp-b-type="ai_commentary"]');
  assert.ok(card, "the client drew the card");
  assert.ok(card.textContent.includes(cardText), "the client says the same words");
  assert.equal(card.textContent.includes(emptyForm), false, "and never the empty-form line");
});

test("the data_field inputs offer the last stored preview's columns and still take a typed name", async () => {
  const view = await pageFor();
  assert.deepEqual(view.report.builder.fields.slice(0, 2), ["headline", "price"],
    "the preview's own table header, first");
  assert.ok(view.report.builder.fields.includes("published"), "and the names the recipe itself uses");

  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 2, needsGoLive: false } }),
  });
  const sortCard = s.document.querySelector('[data-rp-b-card][data-rp-b-type="sort"]');
  s.click(sortCard.querySelector('[data-rp-b-action="edit"]'));
  const field = s.document.querySelector('[data-rp-b-card][data-rp-b-type="sort"] [data-rp-b-field="field"]');
  assert.ok(field, "the sort card has its field input");
  const list = field.getAttribute("list");
  assert.ok(list, "a data_field input points at a suggestion list");
  const options = [...s.document.querySelectorAll(`#${list} option`)].map((option) => option.getAttribute("value"));
  assert.ok(options.includes("headline") && options.includes("price"));
  // Typing a name the list does not hold is accepted, and reaches the save.
  s.input(field, "a-column-nobody-knew");
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the save went out");
  const saved = JSON.parse(put.body).recipe.blocks.find((block) => block.id === "sort1");
  assert.equal(saved.settings.field, "a-column-nobody-knew");
});

test("add, move and remove round-trip to exactly the recipe a save sends", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 2, needsGoLive: false } }),
  });
  // Add a sort through the shape group's own control.
  s.click(s.document.querySelector('[data-rp-b-add="sort"]'));
  let cards = cardsOf(s);
  assert.equal(cards.length, 6);
  const added = cards.find((card) => card.id === "b1");
  assert.equal(added.type, "sort");
  assert.equal(added.id, "b1", "the first free id");
  // Move it up twice: past the table, then past the reordered sort it now sits beside.
  const upOf = (id) => [...s.document.querySelectorAll(`[data-rp-b-id="${id}"] [data-rp-b-action="up"]`)].at(-1);
  s.click(upOf("b1"));
  s.click(upOf("b1"));
  cards = cardsOf(s);
  assert.deepEqual(cards.map((card) => card.id), ["feed", "news", "sort1", "b1", "table1", "chart1"]);
  // Remove the rss block.
  s.click(s.document.querySelector('[data-rp-b-id="news"] [data-rp-b-action="remove"]'));
  cards = cardsOf(s);
  assert.deepEqual(cards.map((card) => card.id), ["feed", "sort1", "b1", "table1", "chart1"]);

  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the save went out");
  const body = JSON.parse(put.body);
  assert.deepEqual(body.recipe.blocks.map((block) => block.id), ["feed", "sort1", "b1", "table1", "chart1"]);
  const newSort = body.recipe.blocks[2];
  assert.deepEqual(newSort.settings, { field: "", direction: "asc" },
    "a new card starts from the schema's own defaults (the validator owns what is missing)");
  assert.equal(body.expectedRev, 1, "the save carries the revision it was built from");
  assert.equal(Object.hasOwn(body, "acceptChangesHash"), false, "and no diff digest when nothing was reviewed");
  assert.equal(savesOf(s)[0].url, `/dashboard/api/reports/${REPORT}/recipe/check`, "check first, then the save");
});

test("a save states what it means from the server's answer, and marks a success with an icon and a word", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: true } }
      : { status: 200, body: { rev: 2, needsGoLive: true } }),
  });
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const status = s.document.querySelector("[data-rp-b-status]");
  const state = status.querySelector('[data-rp-b-state="info"]');
  assert.ok(state, "the go-live sentence is an info state, by attribute");
  assert.equal(state.querySelector(".rp-b-icon").textContent, "•", "an icon, not a colour");
  assert.equal(state.querySelector(".rp-b-word").textContent, builderCopy("reports.builder.needGoLive", "en"));

  // A save that needs no go-live says so, and says it in the ok state with its own icon and word.
  const s2 = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 2, needsGoLive: false } }),
  });
  s2.click(s2.document.querySelector('[data-rp-b-action="save"]'));
  await s2.settle();
  const ok = s2.document.querySelector('[data-rp-b-status] [data-rp-b-state="ok"]');
  assert.ok(ok, "the saved sentence is the ok state");
  assert.equal(ok.querySelector(".rp-b-icon").textContent, "✓");
  assert.equal(ok.querySelector(".rp-b-word").textContent, builderCopy("reports.builder.saved", "en"));
});

test("a 409 conflict says to reload, and never re-sends the text", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 409, body: { error: "conflict", message: "That report changed while this request was in flight. Try again.", rev: 7 } }),
  });
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const status = s.document.querySelector("[data-rp-b-status]");
  assert.match(status.textContent, new RegExp(builderCopy("reports.builder.reload", "en").replace(/\./g, "\\.")));
  assert.equal(s.calls.filter((call) => call.method === "PUT").length, 1, "one attempt, never a retry over the new head");
});

test("a validator path lands on its own card and field", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: () => ({
      status: 200,
      body: { valid: false, errors: ["blocks[2].field", "blocks[0].url"], needsGoLive: false },
    }),
  });
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  assert.equal(s.calls.filter((call) => call.method === "PUT").length, 0, "nothing invalid is saved");
  const sortCard = s.document.querySelector('[data-rp-b-card][data-rp-b-type="sort"]');
  const sortError = sortCard.querySelector("[data-rp-b-error]").textContent;
  assert.match(sortError, /field/, "the sort card names the field it is about");
  const sortInput = sortCard.querySelector('[data-rp-b-field="field"]');
  assert.equal(sortInput.getAttribute("aria-invalid"), "true", "and the input is marked");
  assert.equal(sortCard.querySelector("[data-rp-b-fields]").hasAttribute("hidden"), false, "and the card opened");
  const feedError = s.document.querySelector('[data-rp-b-type="http_json"] [data-rp-b-error]').textContent;
  assert.match(feedError, /url/);
  assert.match(s.document.querySelector("[data-rp-b-status]").textContent,
    new RegExp(builderCopy("reports.builder.invalid", "en")));
});

test("an Advanced-only block is read-only and survives a save untouched", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 2, needsGoLive: false } }),
  });
  const chart = s.document.querySelector('[data-rp-b-card][data-rp-b-type="chart"]');
  assert.equal(chart.getAttribute("data-rp-b-readonly"), "1");
  assert.equal(chart.querySelector('[data-rp-b-action="edit"]'), null, "no form controls for it");
  assert.ok(chart.querySelector('[data-rp-b-action="advanced"]'), "the only offer is Advanced");
  assert.ok(chart.textContent.includes("spec"), "its settings are printed, so the owner sees what it holds");
  // Changing another card and saving carries the chart block through byte for byte.
  s.click(s.document.querySelector('[data-rp-b-card][data-rp-b-type="text"], [data-rp-b-card][data-rp-b-type="table"] [data-rp-b-action="edit"]')
    || s.document.querySelector('[data-rp-b-action="edit"]'));
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  const saved = JSON.parse(put.body).recipe;
  assert.deepEqual(saved.blocks.at(-1), CHART, "the Advanced-only block is exactly what was stored");
});

test("a validator path on a block no form edits lands on its read-only card", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: () => ({
      status: 200,
      body: { valid: false, errors: ["blocks[4].spec"], needsGoLive: false },
    }),
  });
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const chart = s.document.querySelector('[data-rp-b-card][data-rp-b-type="chart"]');
  assert.match(chart.querySelector("[data-rp-b-error]").textContent, /spec/,
    "the Advanced-only card carries the problem its own settings have");
  assert.equal(chart.querySelector("[data-rp-b-fields]"), null, "and grows no inputs for it");
});

test("the Advanced textarea saves the JSON a person typed, and a parse error never saves", async () => {
  const view = await pageFor();
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 2, needsGoLive: false } }),
  });
  const area = s.document.querySelector("[data-rp-b-advanced]");
  assert.ok(area, "the Advanced JSON is on the page");
  assert.deepEqual(JSON.parse(area.value), RECIPE, "and it shows the stored recipe");

  // A broken document is refused in the page, and nothing is sent.
  s.input(area, "{ not json");
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  assert.equal(s.calls.length, 0, "a parse error never reaches the server");
  assert.match(s.document.querySelector("[data-rp-b-status]").textContent,
    new RegExp(builderCopy("reports.builder.notJson", "en").replace(/\./g, "\\.")));

  // Valid JSON that is a recipe goes out as typed.
  const typed = { blocks: [{ id: "only", type: "text", settings: { content: "hello" } }] };
  s.input(area, JSON.stringify(typed));
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  assert.deepEqual(JSON.parse(put.body).recipe, typed);
  assert.equal(JSON.parse(put.body).expectedRev, 1);
});

test("an empty draft opens an empty builder: the empty line, every group, and Add a block", async () => {
  const view = await viewWith({ blocks: [] }, { rev: 0 });
  const html = projectReportPageHtml(view, "en");
  assert.ok(html.includes("data-rp-b-empty"), "the empty line is on the page");
  assert.match(html, new RegExp(builderCopy("reports.builder.empty", "en").replace(/\./g, "\\.")));
  for (const key of GROUPS) assert.ok(html.includes(`data-rp-b-group="${key}"`), `the ${key} group is still offered`);
  assert.ok(html.includes('data-rp-b-add="rss"'), "and its Add a block control");
  assert.equal(html.includes("data-rp-b-card="), false, "no card at all");
  // A fresh draft is at revision 0, and that is what the first save carries.
  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 1, needsGoLive: false } }),
  });
  s.click(s.document.querySelector('[data-rp-b-add="text"]'));
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  const body = JSON.parse(put.body);
  assert.equal(body.expectedRev, 0, "a fresh draft's first save carries revision 0");
  assert.deepEqual(body.recipe.blocks.map((block) => block.type), ["text"]);
});

/* --------------------------------------------------------------- the pending-change review */

test("a pending change opens on the existing diff, with its two choices, before anything is saved", async () => {
  const view = await viewWith(RECIPE, {
    rev: 2,
    pending: {
      headRev: 2,
      liveRev: 1,
      changesHash: "a".repeat(64),
      truncated: false,
      unreadable: false,
      changes: [{
        blockId: "sort1",
        type: "sort",
        kind: "free",
        change: "changed",
        before: { field: "title", direction: "asc" },
        after: { field: "published", direction: "desc" },
      }],
    },
    sealedRecipe: { blocks: [FEED, { ...SORT, settings: { field: "title", direction: "asc" } }] },
  });
  const html = projectReportPageHtml(view, "en");
  assert.ok(!/data-rp-b-pending hidden/.test(html), "the review is open on the page the server drew");
  assert.match(html, new RegExp(builderCopy("reports.builder.pending.title", "en").replace(/\./g, "\\.")));
  assert.match(html, /data-rp-b-pending-action="accept"/);
  assert.match(html, /data-rp-b-pending-action="start-sealed"/);

  const s = boot(view, {
    fetchImpl: (url) => (url.endsWith("/recipe/check")
      ? { status: 200, body: { valid: true, errors: [], needsGoLive: false } }
      : { status: 200, body: { rev: 3, needsGoLive: false } }),
  });
  const rows = [...s.document.querySelectorAll("[data-rp-b-change]")];
  assert.equal(rows.length, 1, "the diff the Apply card draws");
  assert.ok(rows[0].textContent.includes("sort1"));
  assert.ok(rows[0].textContent.includes(builderCopy("reports.builder.before", "en")));
  assert.ok(rows[0].textContent.includes(builderCopy("reports.builder.after", "en")));
  assert.ok(rows[0].textContent.includes("title") && rows[0].textContent.includes("published"),
    "both sides' settings are printed");

  // Save is held at the review: nothing goes out until the owner answers.
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  assert.equal(s.calls.length, 0, "no check, no save, before the review");

  // "Start from the last approved version" replaces the recipe and remembers the digest, and the save
  // that follows carries it.
  s.click(s.document.querySelector('[data-rp-b-pending-action="start-sealed"]'));
  assert.deepEqual(JSON.parse(s.document.querySelector("[data-rp-b-advanced]").value).blocks.map((b) => b.id),
    ["feed", "sort1"], "the sealed recipe is the page's model now");
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  assert.equal(JSON.parse(put.body).acceptChangesHash, "a".repeat(64), "the digest the owner reviewed");
});

test("accepting the diff is the existing Apply tap, bound to the digest the review showed", async () => {
  const view = await viewWith(RECIPE, {
    rev: 2,
    pending: { headRev: 2, liveRev: 1, changesHash: "b".repeat(64), truncated: false, unreadable: false, changes: [] },
  });
  const s = boot(view, { fetchImpl: () => ({ status: 200, body: { ok: true, liveRev: 2 } }) });
  s.click(s.document.querySelector('[data-rp-b-pending-action="accept"]'));
  await s.settle();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].method, "POST");
  assert.equal(s.calls[0].url, `/dashboard/api/reports/${REPORT}/apply`);
  assert.deepEqual(JSON.parse(s.calls[0].body), { expectedRev: 2, changesHash: "b".repeat(64) });
  assert.equal(s.reloads(), 1, "the page comes back with the change applied");
});

test("a 409 pending_change_first opens the review the API is asking for", async () => {
  const view = await pageFor();
  const card = {
    headRev: 2,
    changesHash: "c".repeat(64),
    changes: [{
      blockId: "table1", type: "table", kind: "free", change: "changed",
      before: { columns: ["title"] }, after: { columns: ["title", "published"] },
    }],
  };
  const s = boot(view, {
    fetchImpl: (url) => {
      if (url.endsWith("/recipe/check")) return { status: 200, body: { valid: true, errors: [], needsGoLive: false } };
      if (url.endsWith("/card")) return { status: 200, body: { card } };
      return { status: 409, body: { error: "pending_change_first", message: "reports.builder.pendingChangeFirst" } };
    },
  });
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  assert.ok(s.calls.some((call) => call.method === "GET" && call.url.endsWith("/card")),
    "the review is read from the card route");
  const section = s.document.querySelector("[data-rp-b-pending]");
  assert.equal(section.hasAttribute("hidden"), false, "and opened");
  assert.equal(section.querySelectorAll("[data-rp-b-change]").length, 1);
  assert.ok(section.textContent.includes("table1"));
  // The API's own placeholder sentence is never shown as prose: the page's words are.
  assert.match(s.document.querySelector("[data-rp-b-status]").textContent,
    new RegExp(builderCopy("reports.builder.pending.title", "en").replace(/\./g, "\\.")));
});

/* --------------------------------------------------------------------- what it renders */

test("a hostile column name and a bidi character are text, never markup, and are made visible", async () => {
  const hostile = {
    blocks: [
      { id: "s1", type: "sort", settings: { field: "<script>alert(1)</script>", direction: "asc" } },
      { id: "t1", type: "table", settings: { columns: ["\u202Etxt.exe", "price"], heading: "<b>bold</b>" } },
    ],
  };
  const view = await viewWith(hostile, { fields: ["<script>alert(1)</script>", "\u202Etxt.exe"] });
  const html = projectReportPageHtml(view, "en");
  assert.ok(!html.includes("<script>alert(1)</script>"), "no markup from a recipe value");
  assert.ok(!html.includes("<b>bold</b>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "escaped, as a value");
  // The bidi override is made visible wherever the page PRINTS a value; an input's own value attribute
  // carries the stored text a save would write back, so the printed text is what is checked here.
  const printed = html
    .replace(/value="[^"]*"/g, 'value=""')
    .replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, "<textarea></textarea>");
  assert.equal(printed.includes("\u202E"), false, "no raw right-to-left override in the printed page");
  assert.ok(printed.includes("\\u202e"), "its visible spelling is printed instead");
  assert.match(visibleText("\u202Etxt.exe"), /^\\u202e/);

  // A URL setting is text in an input, never a link, and the client prints values as text too.
  const s = boot(view);
  const card = s.document.querySelector('[data-rp-b-card][data-rp-b-type="sort"]');
  assert.ok(card, "the sort card is on the page");
  assert.equal(card.querySelector("a"), null, "no anchor in a card");
  assert.equal(card.querySelector("script"), null, "no element made from a value");
  assert.ok(card.textContent.includes("<script>alert(1)</script>"), "the hostile value is printed as text");
});

test("no control on the builder is an inline handler", async () => {
  const view = await pageFor();
  const html = projectReportPageHtml(view, "en");
  for (const bad of ["onclick=", "onchange=", "oninput=", "onsubmit=", 'href="javascript:']) {
    assert.equal(html.includes(bad), false, `the markup carries no ${bad}`);
  }
  assert.equal(CLIENT_JS.includes("javascript:"), false, "no javascript: URL in the client either");
  for (const bad of ["innerHTML", "outerHTML", "document.write", "eval(", "new Function"]) {
    assert.equal(CLIENT_JS.includes(bad), false, `the client never uses ${bad}`);
  }
});

/* ------------------------------------------------------------------------- new report */

test("a new report can be built step by step: a name, a draft, and its builder page", async () => {
  const list = {
    project: PROJECT,
    owner: true,
    reports: [],
  };
  const html = projectReportsListHtml(list, "en") + projectReportsDataScript(list, "en");
  assert.ok(html.includes("data-rp-build"), "the build-it form is on the owner's list");
  assert.ok(html.includes(builderCopy("reports.builder.build", "en")), "with its own words");
  assert.ok(html.includes("data-rp-new-recipe"), "and the pasted-recipe form is still there for the people who use it");
  const { window, document } = parseHTML(`<html><body class="shell"><main>${html}</main></body></html>`);
  const calls = [];
  const location = { href: "" };
  window.location = location;
  window.crowCsrf = () => "csrf-abc";
  const ctx = vm.createContext({
    window, document, location, URL,
    fetch: (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, body: init.body ?? null });
      return Promise.resolve({
        status: 201,
        ok: true,
        json: () => Promise.resolve({ report: { id: "rpt-0000000000000099" } }),
      });
    },
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(CLIENT_JS, ctx);
  document.querySelector("[data-rp-build-name]").value = "  Weekly security  ";
  document.querySelector("form[data-rp-build]").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, "one create call, and no recipe save: the builder page saves");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(JSON.parse(calls[0].body), { projectId: PROJECT.id, title: "Weekly security" });
  assert.equal(location.href, "/dashboard/project/garden/reports/rpt-0000000000000099");
});

test("a report the page must not render (a secret-named setting) keeps the read-only recipe list, not a builder", async () => {
  const { createDbClient } = await import("../servers/db.js");
  const { loadReportPage } = await import("../servers/gateway/dashboard/panels/project-reports/data.js");
  const { canonicalJson, recipeHash, sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
  const { blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
  const id = "rpt-0000000000000012";
  const recipe = { blocks: [{ id: "f1", type: "fetch", settings: { url: "https://example.com/x", api_key: "do-not-print" } }] };
  const db = createDbClient();
  try {
    await db.execute({
      sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, status, recipe_json, recipe_rev,
              recipe_hash, sources_hash, live_rev, delivery_mode, comment_tier_default, comment_visibility,
              ai_commentary, pause_reason, sender_account_id, created_at, updated_at)
            VALUES (?, ?, 'owner', 'casa', 'Secret keepr', 'draft', ?, 1, ?, ?, NULL, 'email_link', 'c', 'own', 0, NULL, NULL, 1, 1)`,
      args: [id, PROJECT.id, canonicalJson(recipe), recipeHash(recipe), sourcesHash(recipe, blockRegistry)],
    });
    await db.execute({
      sql: `INSERT INTO report_recipe_revisions
              (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
            VALUES (?, 1, ?, ?, ?, 'owner', 1)`,
      args: [id, canonicalJson(recipe), recipeHash(recipe), sourcesHash(recipe, blockRegistry)],
    });
    const view = await loadReportPage(db, { project: PROJECT, reportId: id, viewer: "owner" });
    assert.equal(view.report.builder, null, "no builder for a recipe the page must not print");
    const html = projectReportPageHtml(view, "en");
    assert.equal(html.includes("do-not-print"), false, "and the value is nowhere on the page");
    assert.ok(html.includes('id="recipe"'), "the read-only recipe list is what it shows");
  } finally {
    db.close();
  }
});