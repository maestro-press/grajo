/**
 * The builder's pending-change view, the review's two choices, and the display rule the page keeps.
 *
 *   - ONE DIFF EVERYWHERE: the builder's pending view (`data.js` `builderOf`) is the head-against-sealed
 *     diff `recipe-diff.js` computes, computed whether or not `pending_free_change` is set, so the digest
 *     the page hands back is the one the owner save's gate checks.
 *   - NO LOCKOUT: a diff the page cannot carry whole (truncated or unreadable) offers no accept, and keeps
 *     "start from the last approved version" — the explicit revert, which the save gate accepts with no
 *     digest at all.
 *   - EVERY RECIPE VALUE IS MADE VISIBLE: a block id, a setting key and a setting value a bot wrote reach
 *     the page with invisible characters spelled out, server-rendered and in the Perch report card.
 *   - THE COPY TABLES SAY WHETHER THEY ARE FINAL, together with the placeholders they hold.
 *
 * Harness: a scratch Crow home with a real keychain file (so the page's own approvals deps verify the
 * seals), an init-db'd crow.db, one project and one LIVE report at a real revision, and the real page read
 * and markup. The Perch card runs the real emitted hub client in a vm (tests/fixtures/perch-hub-vm.mjs).
 * Nothing here touches ~/.crow, and no request leaves this machine.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { parseHTML } from "linkedom";

const root = mkdtempSync(join(tmpdir(), "reports-builder-open-diff-"));
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
mkdirSync(process.env.CROW_DATA_DIR, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
const REPO = new URL("..", import.meta.url).pathname;
// The page's own approvals deps read this key: the seal a go-live writes here is one they can verify.
const KEY = { v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") };
writeFileSync(join(process.env.CROW_HOME, "secrets", "keychain.key"), `${JSON.stringify(KEY)}\n`, { mode: 0o600 });

const { createDbClient } = await import("../servers/db.js");
const { buildApprovalsDeps } = await import("../servers/gateway/reports/approvals-deps.js");
const { approveGoLive, ownerSaveRecipe, updateSettings } = await import(
  "../servers/gateway/reports/approvals.js"
);
const { recipeDiffOf } = await import("../servers/gateway/reports/recipe-diff.js");
const { canonicalJson, recipeHash, sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
const { blockRegistry } = await import("../servers/gateway/reports/blocks/index.js");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { loadReportPage } = await import("../servers/gateway/dashboard/panels/project-reports/data.js");
const { projectReportPageHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");
const { projectReportsClientJs, projectReportsDataScript } = await import(
  "../servers/gateway/dashboard/panels/project-reports/client.js"
);
const { builderCopy } = await import("../servers/gateway/dashboard/panels/project-reports/builder-copy.js");
const { BUILDER_COPY, BUILDER_COPY_FINAL } = await import(
  "../servers/gateway/dashboard/panels/project-reports/builder-copy.js"
);
const { BLOCK_SCHEMA_COPY, BLOCK_SCHEMA_COPY_FINAL } = await import(
  "../servers/gateway/reports/block-schema-copy.js"
);
const { mountHub, openChatSession, makeResponse, findByClass, stdFetch } = await import(
  "./fixtures/perch-hub-vm.mjs"
);

const PROJECT = { id: 1, slug: "garden", name: "Garden" };
const OWNER_ACTOR = Object.freeze({ kind: "owner" });
const SENDER = "ma-0011223344556677";
const T0 = 1_700_000_000_000;
const RECIPE = {
  blocks: [
    { id: "feed", type: "http_json", settings: { url: "https://example.com/items.json" } },
    { id: "intro", type: "text", settings: { content: "This week" } },
    { id: "keep", type: "filter", settings: { field: "title", op: "exists" } },
  ],
};

/** The bot's words in the text block: a head change that keeps the sources hash where it is. */
const BOT_HEAD = {
  blocks: [
    RECIPE.blocks[0],
    { id: "intro", type: "text", settings: { content: "Written by a bot" } },
    RECIPE.blocks[2],
  ],
};
const SEALED_INTRO = RECIPE.blocks[1].settings.content;

let db = null;
let runSeq = 0;

const deps = () => buildApprovalsDeps({ senderReady: async () => true });

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  db = createDbClient();
  await db.execute({
    sql: "INSERT INTO project_spaces (id, slug, name, type, status, archived_at) VALUES (?, ?, ?, 'general', 'active', NULL)",
    args: [PROJECT.id, PROJECT.slug, PROJECT.name],
  });
  // One report is taken live here, so a harness whose go-live setup broke fails before any test reads a page.
  const warm = await liveReport(RECIPE, "Weekly listings");
  assert.equal(warm.rev, 1);
});

after(async () => {
  try { db && db.close(); } catch { /* closed */ }
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- the harness */

/**
 * One report taken live the way the owner's own go-live does it, through the REAL approvals deps (the
 * scratch home's keychain key), with only the run reader and the mail-account reader stubbed: go-live needs
 * a finished preview run and a sender, and neither is what this file is about.
 */
async function liveReport(recipe, title) {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const { rows: scheduleRows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  const scheduleId = Number(scheduleRows[0].id);
  const { id } = await createReport(db, { projectId: PROJECT.id, owner: "owner", botId: "bot-1", title });
  await saveRecipe(db, { reportId: id, recipe, authorKind: "owner" });
  await updateReportColumns(db, id, {
    schedule_id: scheduleId,
    sender_account_id: SENDER,
    delivery_mode: "email_link",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, deps(), {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER_ACTOR,
  });
  runSeq += 1;
  const runId = `prv-${String(runSeq).padStart(4, "0")}`;
  const run = { id: runId, reportId: id, kind: "preview", status: "ok", recipeRev: 1 };
  await approveGoLive(db, buildApprovalsDeps({ senderReady: async () => true, getRun: async () => run }), {
    reportId: id, previewRunId: runId, actor: OWNER_ACTOR,
  });
  const row = await getReport(db, id);
  assert.equal(row.status, "live", `${title} is live`);
  return { id, rev: Number(row.recipe_rev) };
}

/** One revision written STRAIGHT into crow.db, its pointer moved, and `pending_free_change` UNTOUCHED. */
async function writeHeadDirect(report, recipe, { authorKind = "bot", flag = 0 } = {}) {
  const row = await getReport(db, report.id);
  const rev = Number(row.recipe_rev) + 1;
  const json = canonicalJson(recipe);
  await db.execute({
    sql: `INSERT INTO report_recipe_revisions
            (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [report.id, rev, json, recipeHash(recipe), sourcesHash(recipe, blockRegistry), authorKind, T0],
  });
  await db.execute({
    sql: "UPDATE reports SET recipe_rev = ?, recipe_json = ?, recipe_hash = ?, sources_hash = ?, pending_free_change = ? WHERE id = ?",
    args: [rev, json, recipeHash(recipe), sourcesHash(recipe, blockRegistry), flag, report.id],
  });
  return rev;
}

/** The builder's own read of one report, as the owner's page makes it. */
async function builderOfReport(reportId) {
  const view = await loadReportPage(db, { project: PROJECT, reportId, viewer: "owner", lang: "en" });
  assert.ok(view, `${reportId}: the page data is there`);
  assert.ok(view.report.builder, `${reportId}: the owner's read carries a builder`);
  return view;
}

/* -------------------------------------------------------------------- the client harness */

const CLIENT_HTML = projectReportsClientJs();
const CLIENT_JS = CLIENT_HTML.slice(
  CLIENT_HTML.indexOf("<script>") + "<script>".length, CLIENT_HTML.lastIndexOf("</script>"),
);

/** The real page and the real client, with fetch stubbed: every call is recorded, `answer` decides. */
function boot(view, answer) {
  const html = projectReportPageHtml(view, "en") + projectReportsDataScript(view, "en");
  const { window, document } = parseHTML(`<html><body class="shell"><main>${html}</main></body></html>`);
  const calls = [];
  const location = { href: "https://crow.example.ts.net/dashboard/project/garden/reports", reload() {} };
  window.location = location;
  window.crowCsrf = () => "csrf-abc";
  const fetchStub = (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, body: init.body ?? null });
    const reply = answer(String(url), init.method);
    return Promise.resolve({
      status: reply.status,
      ok: reply.status >= 200 && reply.status < 300,
      json: () => Promise.resolve(reply.body),
    });
  };
  const ctx = vm.createContext({
    window, document, location, fetch: fetchStub, URL,
    console: { log() {}, warn() {}, error() {} },
  });
  vm.runInContext(CLIENT_JS, ctx);
  const click = (el) => el.dispatchEvent(new window.Event("click", { bubbles: true }));
  const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
  return { window, document, click, settle, calls };
}

/* ------------------------------------- 1. one diff, with or without the flag */

test("a head written straight into crow.db with no flag is the builder's pending view, digest and all", async () => {
  const report = await liveReport(RECIPE, "Straight in");
  const rev = await writeHeadDirect(report, BOT_HEAD, { flag: 0 });
  const row = await getReport(db, report.id);
  assert.equal(Number(row.pending_free_change), 0, "a bot that writes SQL sets no column");

  const view = await builderOfReport(report.id);
  const pending = view.report.builder.pending;
  assert.ok(pending, "the review is open: the head is not the revision the seal names");
  assert.equal(pending.headRev, rev);
  assert.equal(pending.truncated, false);
  assert.equal(pending.unreadable, false);
  assert.equal(pending.changes.length, 1, "the one block that moved");
  assert.equal(pending.changes[0].blockId, "intro");
  assert.deepEqual(pending.changes[0].before, RECIPE.blocks[1].settings);
  assert.deepEqual(pending.changes[0].after, BOT_HEAD.blocks[1].settings);
  assert.equal(pending.changesHash, (await recipeDiffOf(db, row, blockRegistry)).changesHash,
    "the digest the page sends is the digest the save gate checks");

  const html = projectReportPageHtml(view, "en");
  assert.ok(!/data-rp-b-pending hidden/.test(html), "the review is open on the page the server drew");
  assert.ok(html.includes('data-rp-b-change-kind='), "with the change listed");
  assert.ok(html.includes('data-rp-b-pending-action="accept"'), "and the one-tap accept offered");
  assert.ok(html.includes('data-rp-b-pending-action="start-sealed"'), "and the way back to the approved one");

  // The digest that page carries is what the save gate accepts.
  const saved = await ownerSaveRecipe(db, deps(), {
    reportId: report.id,
    recipe: BOT_HEAD,
    actor: OWNER_ACTOR,
    expectedRev: pending.headRev,
    acceptChangesHash: pending.changesHash,
  });
  assert.equal(saved.rev, rev + 1);
  assert.equal(Number((await getReport(db, report.id)).pending_free_change), 0);
});

test("an untouched head is no pending change at all, so a save is never held at an empty review", async () => {
  const report = await liveReport(RECIPE, "Untouched");
  const view = await builderOfReport(report.id);
  assert.equal(view.report.builder.pending, null, "nothing waits");
  assert.ok(/data-rp-b-pending hidden/.test(projectReportPageHtml(view, "en")));
});

/* ------------------------------------- 2. no lockout when the diff cannot be carried */

test("a truncated diff offers no accept and keeps the way back to the approved version", async () => {
  const report = await liveReport(RECIPE, "Truncated");
  const blocks = [...RECIPE.blocks];
  blocks.push({ id: "huge", type: "text", settings: { content: "x".repeat(17 * 1024) } });
  for (let i = 0; i < 41; i += 1) {
    blocks.push({ id: `f${i}`, type: "filter", settings: { field: "title", op: "exists", tag: `t${i}` } });
  }
  await writeHeadDirect(report, { blocks });

  const view = await builderOfReport(report.id);
  assert.equal(view.report.builder.pending.truncated, true, "no page carries this whole");
  assert.ok(view.report.builder.sealedRecipe, "the approved recipe is loaded for the way back");
  const html = projectReportPageHtml(view, "en");
  assert.ok(html.includes(builderCopy("reports.builder.pending.truncated", "en")));
  assert.equal(html.includes('data-rp-b-pending-action="accept"'), false,
    "a digest of a list nobody saw is not a decision");
  assert.ok(html.includes('data-rp-b-pending-action="start-sealed"'), "the owner's way out stays");

  // The way back saves with NO digest, and the head it writes is the approved recipe.
  const saved = await ownerSaveRecipe(db, deps(), {
    reportId: report.id, recipe: view.report.builder.sealedRecipe, actor: OWNER_ACTOR,
  });
  assert.equal(saved.restamped, true, "the approved content is what the report already runs");
  const { rows } = await db.execute({
    sql: "SELECT recipe_json FROM report_recipe_revisions WHERE report_id = ? AND rev = ?",
    args: [report.id, saved.rev],
  });
  const head = JSON.parse(rows[0].recipe_json);
  assert.deepEqual(head.blocks.map((block) => block.id), RECIPE.blocks.map((block) => block.id));
  assert.equal(head.blocks.find((block) => block.id === "intro").settings.content, SEALED_INTRO,
    "the bot's words are gone from the head");
  assert.equal(head.blocks.some((block) => block.id === "huge"), false);
});

test("an unreadable diff offers no accept and keeps the way back to the approved version", async () => {
  const report = await liveReport(RECIPE, "Unreadable");
  const row = await getReport(db, report.id);
  const rev = Number(row.recipe_rev) + 1;
  // A revision row whose text is not a recipe: a head nobody can compare with anything.
  await db.execute({
    sql: `INSERT INTO report_recipe_revisions
            (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
          VALUES (?, ?, '{ not a recipe', ?, ?, 'bot', ?)`,
    args: [report.id, rev, "a".repeat(64), "b".repeat(64), T0],
  });
  await db.execute({
    sql: "UPDATE reports SET recipe_rev = ? WHERE id = ?",
    args: [rev, report.id],
  });

  const view = await builderOfReport(report.id);
  assert.equal(view.report.builder.pending.unreadable, true);
  const html = projectReportPageHtml(view, "en");
  assert.ok(html.includes(builderCopy("reports.builder.pending.unreadable", "en")));
  assert.equal(html.includes('data-rp-b-pending-action="accept"'), false);
  assert.ok(html.includes('data-rp-b-pending-action="start-sealed"'));
});

/* ------------------------------------- 3. the owner can always accept the diff the page showed */

test("a source change one tap cannot apply is still a diff the owner can accept for the save", async () => {
  const report = await liveReport(RECIPE, "Source change");
  const sourceHead = {
    blocks: [
      { id: "feed", type: "http_json", settings: { url: "https://example.com/other.json" } },
      RECIPE.blocks[1],
      RECIPE.blocks[2],
    ],
  };
  await writeHeadDirect(report, sourceHead);
  const view = await builderOfReport(report.id);
  const pending = view.report.builder.pending;
  assert.equal(pending.changes[0].kind, "source", "a source block is never a free change");

  const s = boot(view, (url, method) => {
    if (url.endsWith("/apply")) {
      return { status: 409, body: { error: "go_live_needed", message: "Preview and go live again." } };
    }
    if (url.endsWith("/recipe/check")) {
      return { status: 200, body: { valid: true, errors: [], needsGoLive: true } };
    }
    if (method === "PUT" && url.endsWith("/recipe")) {
      return { status: 200, body: { rev: pending.headRev + 1, needsGoLive: true } };
    }
    return { status: 404, body: { error: "not_found" } };
  });
  // Save is held until the owner answers the review.
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  assert.equal(s.calls.length, 0, "nothing goes out before the review is answered");

  // The one tap refuses (a source change needs a go-live), and the page keeps the digest of the diff it
  // showed: the save that follows carries it, and its own answer says a go-live is needed.
  s.click(s.document.querySelector('[data-rp-b-pending-action="accept"]'));
  await s.settle();
  assert.match(s.document.querySelector("[data-rp-b-status]").textContent, /Preview and go live again\./);
  s.click(s.document.querySelector('[data-rp-b-action="save"]'));
  await s.settle();
  const put = s.calls.find((call) => call.method === "PUT");
  assert.ok(put, "the save went out");
  const body = JSON.parse(put.body);
  assert.equal(body.acceptChangesHash, pending.changesHash, "the digest of the diff the owner reviewed");
  assert.equal(body.expectedRev, pending.headRev);
  assert.equal(s.calls.filter((call) => call.url.endsWith("/apply")).length, 1, "one tap, never a loop");
});

/* ------------------------------------- 4. every recipe value the page prints is made visible */
test("a block id, a setting key and a setting value a bot wrote all come out with their characters visible", async () => {
  const report = await liveReport(RECIPE, "Hostile values");
  const hostileId = "\u202Eevil";
  const hostileKey = "note\u0007";
  const hostileValue = "row\u202Egnp.txt";
  await writeHeadDirect(report, {
    blocks: [
      RECIPE.blocks[0],
      { id: hostileId, type: "text", settings: { content: hostileValue, [hostileKey]: hostileValue } },
      RECIPE.blocks[2],
    ],
  });

  const view = await builderOfReport(report.id);
  const html = projectReportPageHtml(view, "en");
  // The card's own id label, the setting key and the setting value, printed by the builder.
  assert.ok(html.includes('<span class="rp-block-id">\\u202eevil</span>'), "the id is spelled out");
  assert.ok(html.includes('<span class="rp-setting-key">note\\u0007</span>'), "the key is spelled out");
  assert.ok(html.includes(": row\\u202egnp.txt"), "the value is spelled out");

  // Nothing the page PRINTS carries a raw override or control character. An input's own value attribute,
  // the Advanced textarea and a control's own data attributes carry the stored text a save writes back (or
  // the block the client has to find), so they are not what is printed.
  const printed = html
    .replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, "<textarea></textarea>")
    .replace(/ [a-zA-Z-]+="[^"]*"/g, "");
  assert.equal(printed.includes("\u202E"), false, "no raw right-to-left override");
  assert.equal(printed.includes("\u0007"), false, "no raw bell character");
});

/* ------------------------------------- 5. the Perch report card applies the same rule */

test("a Perch report card prints a bot's settings value with its invisible characters spelled out", async () => {
  const RID = "rpt-0123456789abcdef";
  const SID = "perchlive-aaaaaaaa";
  const hostile = "row\u202Egnp.txt";
  const card = {
    report: {
      id: RID, title: "Weekly numbers", status: "live", live: true, pauseReason: null,
      recipeRev: 2, liveRev: 1, pendingFreeChange: true, deliveryMode: "email_link",
    },
    headRev: 2,
    changesHash: "a".repeat(64),
    changes: [{
      blockId: "table1", type: "table", kind: "free", change: "changed",
      before: { heading: "Old" }, after: { heading: hostile, "k\u0007ey": hostile },
    }],
    sender: null, schedule: null, scheduleProposal: null, preview: null,
    sources: [], recipients: [], steps: [], hosts: [], credentials: [],
  };
  const impl = (method, path) => {
    if (/^\/interactive\/(perchlive-[0-9a-f]{8})\/reports$/.test(path) && method === "GET") {
      return makeResponse(200, { reports: [{ id: RID }] });
    }
    if (method === "GET" && path === `/dashboard/api/reports/${RID}/card`) {
      return makeResponse(200, { card });
    }
    return stdFetch()(method, path);
  };
  const hub = await mountHub({ fetchImpl: impl, lang: "en" });
  hub.win.crowCsrf = () => "csrf-abc";
  await openChatSession(hub, SID);
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));

  const lines = [];
  const walk = (node) => {
    if (String(node.className || "").split(" ").includes("rcard-setting")) lines.push(node.textContent);
    for (const child of node.children || []) walk(child);
  };
  walk(hub.els["perch-transcript"]);
  assert.ok(lines.length >= 2, "the diff's settings are printed");
  assert.ok(lines.some((line) => line.includes("row\\u202egnp.txt")), `the value is spelled out: ${lines.join(" | ")}`);
  assert.ok(lines.some((line) => line.includes("k\\u0007ey")), "and so is the key");
  assert.equal(lines.some((line) => line.includes("\u202E")), false, "no raw override reaches the card");
  assert.ok(findByClass(hub.els["perch-transcript"], "rcard-change"), "the change is on the card");
});

/* ------------------------------------- 6. the copy tables say whether they are final */

/** Does any value in this table still equal its own key (a placeholder)? */
function holdsAPlaceholder(table) {
  return Object.entries(table).some(([key, value]) => value.en === key || value.es === key);
}

test("each copy table's FINAL flag is false while a value is its own key, and true only when none is", () => {
  assert.equal(BLOCK_SCHEMA_COPY_FINAL, !holdsAPlaceholder(BLOCK_SCHEMA_COPY),
    "the field schema's copy flag matches the table it describes");
  assert.equal(BUILDER_COPY_FINAL, !holdsAPlaceholder(BUILDER_COPY),
    "the builder's copy flag matches the table it describes");
  // Both tables carry the owner's approved words, so both flags say so.
  assert.equal(BLOCK_SCHEMA_COPY_FINAL, true);
  assert.equal(BUILDER_COPY_FINAL, true);
});