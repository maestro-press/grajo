// The owner's save on a LIVE report never passes a head the owner has not read — re-stamping or
// needs-go-live, the two are the same gate.
//
//   1. `refuseUnseenChange` refuses EVERY owner save on a live report (`pending_change_first`) while
//      `pending_free_change` is set or the head revision differs from the one the verified live seal names,
//      unless the request carries the diff digest the Apply card shows (`acceptChangesHash`).
//   2. The card (`GET /:id/card`) carries that diff even when `pending_free_change` is 0, so the digest a
//      page sends is always the digest the gate checks.
//   3. A save whose recipe is the sealed revision's own is an explicit REVERT and is accepted with no
//      digest at all — which is the owner's way out when the diff itself cannot be shown (truncated or
//      unreadable), where no digest is ever accepted.
//
// Harness: one init-db'd scratch crow.db (CROW_DATA_DIR under a temp dir, so nothing can touch a real Crow
// data dir), an ephemeral express app holding the REAL reports API router over the REAL store, approvals and
// diff modules, an injected keychain seed, and a stub dashboardAuth/ownerCheck.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const root = mkdtempSync(join(tmpdir(), "reports-owner-save-unseen-"));
mkdirSync(join(root, "data"), { recursive: true });
mkdirSync(join(root, "home"), { recursive: true });
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "tasks.db");
const REPO = new URL("..", import.meta.url).pathname;

const { default: express } = await import("express");
const { createDbClient } = await import("../servers/db.js");
const { reportsApiRouter, REPORTS_API_PREFIX } = await import("../servers/gateway/routes/reports-api.js");
const { approveGoLive, botSaveRecipe, ownerSaveRecipe, updateSettings } = await import(
  "../servers/gateway/reports/approvals.js"
);
const { recipeDiffOf } = await import("../servers/gateway/reports/recipe-diff.js");
const { canonicalJson, recipeHash, sourcesHash } = await import("../servers/gateway/reports/recipe-hash.js");
const {
  createReport, getReport, getRevision, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");

const OWNER_ACTOR = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 9);
const T0 = 1_700_000_000_000;
const PROJECT = 7;
const SENDER = "ma-0011223344556677";

const RECIPE = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=1" } },
    { id: "b2", type: "text", settings: { content: "This week" } },
    { id: "b3", type: "filter", settings: { field: "title", op: "exists" } },
  ],
};

/** The bot's own words in a text block: a change that keeps the sources hash where it is. */
const BOT_TEXT_EDIT = {
  blocks: [
    RECIPE.blocks[0],
    { id: "b2", type: "text", settings: { content: "Written by a bot" } },
    RECIPE.blocks[2],
  ],
};

/** A source change: a different URL, so a save of it needs a fresh preview and a go-live. */
const SOURCE_EDIT = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=2" } },
    RECIPE.blocks[1],
    RECIPE.blocks[2],
  ],
};

/** A model block a bot added, carrying a prompt the owner never wrote. */
const AI_BLOCK = { id: "ai", type: "ai_commentary", settings: { prompt: "Sell the listings." } };

let db = null;
let server = null;
const runs = {};

/** The approvals seam every direct call and the router share. */
const deps = {
  loadSeed: () => ({ seed: SEED }),
  now: () => T0,
  senderReady: async () => true,
  getRun: async (_db, runId) => runs[runId] ?? null,
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: process.env.CROW_DATA_DIR },
    stdio: "pipe",
    cwd: REPO,
  });
  db = createDbClient();

  const app = express();
  const sessionGate = (req, res, next) => { req.dashboardSession = "test"; next(); };
  app.use(reportsApiRouter(sessionGate, { ownerCheck: async () => true, approvalsDeps: deps }));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
});

after(async () => {
  if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  try { db && db.close(); } catch { /* closed */ }
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------- the harness */

function request(method, path, body) {
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = payload === null ? {} : {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

const get = (path) => request("GET", path);
const put = (path, body) => request("PUT", path, body);
const recipePath = (id) => `${REPORTS_API_PREFIX}/${id}/recipe`;
const cardPath = (id) => `${REPORTS_API_PREFIX}/${id}/card`;

async function addSchedule() {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  return Number(rows[0].id);
}

/** One saved report with the settings a go-live needs: a schedule row and a sealed sender. */
async function makeReport({ recipe = RECIPE } = {}) {
  const scheduleId = await addSchedule();
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings",
  });
  const saved = await saveRecipe(db, { reportId: id, recipe, authorKind: "owner" });
  await updateReportColumns(db, id, {
    schedule_id: scheduleId,
    sender_account_id: SENDER,
    delivery_mode: "email_link",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, deps, {
    reportId: id, settings: { sender_account_id: SENDER }, actor: OWNER_ACTOR,
  });
  return { id, rev: saved.rev };
}

let runCount = 0;

/** One report taken live the way the owner's own go-live does it. */
async function liveReport(options = {}) {
  const report = await makeReport(options);
  runCount += 1;
  const runId = `prv-${String(runCount).padStart(4, "0")}`;
  runs[runId] = { id: runId, reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev };
  await approveGoLive(db, deps, { reportId: report.id, previewRunId: runId, actor: OWNER_ACTOR });
  const row = await getReport(db, report.id);
  assert.equal(row.status, "live", "the report is live");
  return { ...report, runId };
}

/**
 * One revision written STRAIGHT into crow.db, the shape a bot with the database can make: a new
 * `recipe_json`, its hash columns and the head pointer, and no `pending_free_change` column touched.
 */
async function writeHeadDirect(report, recipe, { authorKind = "bot", flag = 0 } = {}) {
  const row = await getReport(db, report.id);
  const rev = Number(row.recipe_rev) + 1;
  const json = canonicalJson(recipe);
  await db.execute({
    sql: `INSERT INTO report_recipe_revisions
            (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [report.id, rev, json, recipeHash(recipe), sourcesHash(recipe, undefined), authorKind, T0],
  });
  await db.execute({
    sql: "UPDATE reports SET recipe_rev = ?, recipe_json = ?, recipe_hash = ?, sources_hash = ?, pending_free_change = ? WHERE id = ?",
    args: [rev, json, recipeHash(recipe), sourcesHash(recipe, undefined), flag, report.id],
  });
  return rev;
}

/** The diff digest the review shows, from the same module (and registry) the gate asks. */
async function diffOf(reportId) {
  return recipeDiffOf(db, await getReport(db, reportId));
}

/** How many rows a refused save must leave exactly as they were. */
async function rowCounts(reportId) {
  const counts = {};
  for (const [name, sql] of [
    ["revisions", { sql: "SELECT COUNT(*) AS n FROM report_recipe_revisions WHERE report_id = ?", args: [reportId] }],
    ["audit", { sql: "SELECT COUNT(*) AS n FROM report_approvals_audit WHERE report_id = ?", args: [reportId] }],
    ["state", { sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ?", args: [reportId] }],
  ]) {
    const { rows } = await db.execute(sql);
    counts[name] = Number(rows[0].n);
  }
  const row = await getReport(db, reportId);
  counts.head = Number(row.recipe_rev);
  counts.updatedAt = row.updated_at;
  counts.pending = Number(row.pending_free_change);
  return counts;
}

/** The blocks of one saved revision, as the store wrote them. */
async function blocksOf(reportId, rev) {
  const revision = await getRevision(db, reportId, Number(rev));
  return revision == null ? null : JSON.parse(revision.recipe_json).blocks;
}

/* ---------------------------------------- 1. every live save answers for the head it writes over */

test("an owner save over a bot's free head is 409 without the digest, and nothing is written", async () => {
  const report = await liveReport();
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });
  assert.equal(bot.pendingFreeChange, true);

  const before = await rowCounts(report.id);
  const refused = await put(recipePath(report.id), {
    recipe: BOT_TEXT_EDIT, expectedRev: bot.rev,
  });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");
  assert.deepEqual(await rowCounts(report.id), before, "no revision, no seal, no flag moved");

  // The digest the review shows is what lets the same save through, and it clears the flag it accepted.
  const diff = await diffOf(report.id);
  assert.deepEqual(diff.changes.map((change) => change.blockId), ["b2"]);
  const accepted = await put(recipePath(report.id), {
    recipe: BOT_TEXT_EDIT, expectedRev: bot.rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.rev, bot.rev + 1);
  const row = await getReport(db, report.id);
  assert.equal(Number(row.pending_free_change), 0, "the accepted change is no longer pending");
});

test("a needs-go-live owner save over a bot head is refused too: a save nobody read is not a save", async () => {
  const report = await liveReport();
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: SOURCE_EDIT });
  assert.equal(bot.needsGoLive, true, "the bot's source change never re-stamps");

  // The save would put nothing live (it needs a go-live), and it is STILL the gate's: it writes a whole
  // recipe over a revision the owner has not read.
  const before = await rowCounts(report.id);
  const refused = await put(recipePath(report.id), { recipe: SOURCE_EDIT, expectedRev: bot.rev });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");
  assert.deepEqual(await rowCounts(report.id), before, "nothing was written");

  const diff = await diffOf(report.id);
  const accepted = await put(recipePath(report.id), {
    recipe: SOURCE_EDIT, expectedRev: bot.rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.needsGoLive, true, "the report still needs the owner's go-live");
  assert.equal(accepted.json.restamped, false);
});

test("a bot's ai_commentary prompt, then an unrelated owner change, is 409 until the diff is accepted", async () => {
  const report = await liveReport();
  // The bot adds a model block whose prompt the owner never wrote. Adding a source-bearing block is never
  // a free change, so the owner's save of it could not re-stamp the seal.
  const withPrompt = { blocks: [RECIPE.blocks[0], AI_BLOCK, RECIPE.blocks[2]] };
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: withPrompt });
  assert.equal(bot.needsGoLive, true);

  // The owner's own edit is somewhere else entirely: the filter's operator.
  const unrelated = {
    blocks: [RECIPE.blocks[0], AI_BLOCK, { id: "b3", type: "filter", settings: { field: "title", op: "ne", value: "x" } }],
  };
  const before = await rowCounts(report.id);
  const refused = await put(recipePath(report.id), { recipe: unrelated, expectedRev: bot.rev });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");
  assert.deepEqual(await rowCounts(report.id), before, "nothing was written");

  // The reviewer's view of that head names the block the bot added, and its digest is the way through.
  const diff = await diffOf(report.id);
  assert.equal(diff.changes.some((change) => change.blockId === "ai" && change.change === "added"), true);
  assert.equal(diff.changes.some((change) => change.blockId === "b2" && change.change === "removed"), true,
    "the text block the bot's recipe dropped");
  const accepted = await put(recipePath(report.id), {
    recipe: unrelated, expectedRev: bot.rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.restamped, false, "a model block is a live-set change");

  // What the save wrote is the owner's recipe, prompt included, and the report runs it only after a
  // fresh preview and the owner's go-live (the answer says so).
  assert.deepEqual(await blocksOf(report.id, accepted.json.rev), unrelated.blocks);
});

test("a stale digest is the same refusal: only the CURRENT head's diff is a decision", async () => {
  const report = await liveReport();
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });
  const stale = (await diffOf(report.id)).changesHash;
  // The head moves after the review was drawn: a newer bot save, so the digest names a diff that is gone.
  await botSaveRecipe(db, deps, {
    reportId: report.id,
    recipe: { blocks: [RECIPE.blocks[0], { id: "b2", type: "text", settings: { content: "Later" } }, RECIPE.blocks[2]] },
  });
  const before = await rowCounts(report.id);
  for (const body of [
    { recipe: BOT_TEXT_EDIT, expectedRev: bot.rev + 1, acceptChangesHash: stale },
    { recipe: BOT_TEXT_EDIT, expectedRev: bot.rev + 1, acceptChangesHash: "b".repeat(64) },
  ]) {
    const refused = await put(recipePath(report.id), body);
    assert.equal(refused.status, 409, `${JSON.stringify(body)}: ${refused.text}`);
    assert.equal(refused.json.error, "pending_change_first");
  }
  assert.deepEqual(await rowCounts(report.id), before, "nothing was written");

  // The current head's own digest still works.
  const fresh = await diffOf(report.id);
  const accepted = await put(recipePath(report.id), {
    recipe: BOT_TEXT_EDIT, expectedRev: bot.rev + 1, acceptChangesHash: fresh.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
});

test("a report that is not live is unchanged: a bot head never holds an owner's draft save back", async () => {
  const report = await makeReport();
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });
  const saved = await put(recipePath(report.id), { recipe: RECIPE });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.needsGoLive, false);
});

/* ------------------------------------- 2. the card carries the diff the gate will ask about */

test("a head written straight into crow.db with no flag is on the card, and its digest saves", async () => {
  const report = await liveReport();
  const rev = await writeHeadDirect(report, BOT_TEXT_EDIT, { authorKind: "owner", flag: 0 });
  const row = await getReport(db, report.id);
  assert.equal(Number(row.pending_free_change), 0, "no column was set: the flag is not what a card reads");

  const card = await get(cardPath(report.id));
  assert.equal(card.status, 200, card.text);
  assert.equal(card.json.card.headRev, rev);
  assert.equal(card.json.card.report.live, true);
  assert.equal(card.json.card.changes.length, 1, "the card shows the change that is waiting");
  assert.equal(card.json.card.changes[0].blockId, "b2");
  assert.deepEqual(card.json.card.changes[0].before, RECIPE.blocks[1].settings);
  assert.deepEqual(card.json.card.changes[0].after, BOT_TEXT_EDIT.blocks[1].settings);
  assert.equal(card.json.card.changesHash, (await diffOf(report.id)).changesHash,
    "the digest the page sends is the digest the save gate checks");

  const saved = await put(recipePath(report.id), {
    recipe: BOT_TEXT_EDIT, expectedRev: card.json.card.headRev, acceptChangesHash: card.json.card.changesHash,
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.rev, rev + 1);
});

/* ------------------------------------- 3. no lockout when the diff cannot be shown at all */

test("a truncated diff: the owner reverts to the sealed recipe and saves, and no bot block lands", async () => {
  const report = await liveReport();
  const sealedRevision = await getRevision(db, report.id, report.rev);
  const sealedRecipe = JSON.parse(sealedRevision.recipe_json);

  // A bot writes a head no page can carry whole: one settings object past the card's bound, and more
  // blocks than a card lists.
  const blocks = [...RECIPE.blocks];
  blocks.push({
    id: "oversized",
    type: "text",
    settings: { content: "x".repeat(17 * 1024) },
  });
  for (let i = 0; i < 41; i += 1) {
    blocks.push({ id: `f${i}`, type: "filter", settings: { field: "title", op: "exists", tag: `t${i}` } });
  }
  const botHead = { blocks };
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: botHead });
  const diff = await diffOf(report.id);
  assert.equal(diff.truncated, true, "the review cannot carry this diff whole");

  // Nothing to accept: the digest of a list nobody saw is not a decision. So the save the page offers is
  // the explicit revert — the sealed vocabulary, with NO acceptChangesHash — and it is accepted.
  const refused = await put(recipePath(report.id), { recipe: BOT_TEXT_EDIT });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");

  const reverted = await put(recipePath(report.id), { recipe: sealedRecipe });
  assert.equal(reverted.status, 200, reverted.text);
  assert.equal(reverted.json.restamped, true, "the sealed content is what the report already runs");

  const headBlocks = await blocksOf(report.id, reverted.json.rev);
  assert.deepEqual(headBlocks.map((block) => block.id), sealedRecipe.blocks.map((block) => block.id),
    "the head is the approved revision, block for block");
  assert.equal(headBlocks.some((block) => block.settings && block.settings.tag), false,
    "no block a bot wrote survives the revert");
  assert.equal(headBlocks.some((block) => block.id === "oversized"), false);
  assert.equal(Number((await getReport(db, report.id)).pending_free_change), 0,
    "the revert settles the change that was waiting");
});

test("a revert is the sealed recipe, not merely a recipe the bot also liked", async () => {
  const report = await liveReport();
  const sealedRevision = await getRevision(db, report.id, report.rev);
  const sealedRecipe = JSON.parse(sealedRevision.recipe_json);
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });

  // The head carries the bot's words. A save of the head (not the sealed recipe) is still the gate's.
  const refused = await put(recipePath(report.id), { recipe: BOT_TEXT_EDIT });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");

  // The sealed recipe's own words are the revert, and need no digest. Its text stamp is the save's, so the
  // comparison is made with the stamp set aside.
  const reverted = await put(recipePath(report.id), { recipe: sealedRecipe });
  assert.equal(reverted.status, 200, reverted.text);
  assert.equal(JSON.parse((await getRevision(db, report.id, reverted.json.rev)).recipe_json)
    .blocks.find((block) => block.id === "b2").settings.content, RECIPE.blocks[1].settings.content);
});

test("an explicit revert of a text block the bot rewrote is accepted, stamp and all", async () => {
  const report = await liveReport();
  // A longer run of saves so the sealed revision's text block carries a `bot` stamp: the bot wrote it.
  const botWords = { blocks: [RECIPE.blocks[0], { id: "b2", type: "text", settings: { content: "Bot words" } }, RECIPE.blocks[2]] };
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: botWords });
  const diff = await diffOf(report.id);
  const approved = await put(recipePath(report.id), {
    recipe: botWords, expectedRev: (await getReport(db, report.id)).recipe_rev,
    acceptChangesHash: diff.changesHash,
  });
  assert.equal(approved.status, 200, approved.text);

  // A later bot save rewrites those words again; the owner saves the words they approved, which is the
  // revision the seal now names, with the stamp the sealed text carries.
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });
  const sealedRevision = await getRevision(db, report.id, Number((await getReport(db, report.id)).live_rev));
  const reverted = await put(recipePath(report.id), { recipe: JSON.parse(sealedRevision.recipe_json) });
  assert.equal(reverted.status, 200, reverted.text);
  assert.equal(reverted.json.restamped, true);
});

/* ------------------------------------------------- 4. the gate, called directly (no route) */

test("ownerSaveRecipe is the same gate the route is, and a revert needs no digest", async () => {
  const report = await liveReport();
  await botSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT });
  await assert.rejects(
    () => ownerSaveRecipe(db, deps, { reportId: report.id, recipe: BOT_TEXT_EDIT, actor: OWNER_ACTOR }),
    (err) => err.code === "pending_change_first",
  );
  const sealedRevision = await getRevision(db, report.id, report.rev);
  const saved = await ownerSaveRecipe(db, deps, {
    reportId: report.id, recipe: JSON.parse(sealedRevision.recipe_json), actor: OWNER_ACTOR,
  });
  assert.equal(saved.restamped, true);
  assert.equal(Number((await getReport(db, report.id)).pending_free_change), 0);
});