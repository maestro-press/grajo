// The owner's recipe save, guarded: the two ways a page's save could bless something the owner never saw.
//
//   1. HIGH-1, a STALE SAVE. `PUT /:id/recipe` reads an optional `expectedRev`; a head that moved since the
//      page was drawn is 409 `conflict` and nothing is written (the store's own compare-and-set).
//   2. MED-1, A CHANGE THE OWNER NEVER SAW. On a LIVE report EVERY owner save — the re-stamping one and the
//      needs-go-live one alike — is refused 409 `pending_change_first` while `pending_free_change` is set or
//      the head revision is not the revision the verified live seal names, unless the request carries the
//      diff digest the Apply card shows (`acceptChangesHash`) or the recipe IS the sealed one (an explicit
//      revert), which is the same digest `recipe-diff.js` computes for both. No decision reads a revision's
//      `author` column (a bot writes it), which is why one of the changes below is inserted straight into
//      crow.db.
//
// Plus MED-2, `POST /:id/recipe/check`: the read-only answer to "what would a save mean?" — the validator's
// own problems and the server's own `needsGoLive`, writing nothing, answering exactly what the save then
// answers.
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

const root = mkdtempSync(join(tmpdir(), "reports-owner-save-"));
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
const { createReport, getReport, saveRecipe, updateReportColumns } = await import(
  "../servers/gateway/reports/store.js"
);

const OWNER_ACTOR = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 9);
const T0 = 1_700_000_000_000;
const PROJECT = 7;
const SENDER = "ma-0011223344556677";

/** The two live-set sentences this file is about. */
const CONFLICT = "That report changed while this request was in flight. Try again.";

const RECIPE = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=1" } },
    { id: "b2", type: "filter", settings: { field: "title", op: "exists" } },
  ],
};

/** A free change: the same source, a different filter. */
const FREE_EDIT = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=1" } },
    { id: "b2", type: "filter", settings: { field: "title", op: "contains", value: "listing" } },
  ],
};

/** A source change: a different URL, so the report needs a fresh preview and a go-live. */
const SOURCE_EDIT = {
  blocks: [
    { id: "b1", type: "http_json", settings: { url: "https://api.example.com/items?page=2" } },
    { id: "b2", type: "filter", settings: { field: "title", op: "exists" } },
  ],
};

let db = null;
let server = null;
let ownerAllowed = true;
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
  const ownerCheck = async () => ownerAllowed;
  app.use(reportsApiRouter(sessionGate, { ownerCheck, approvalsDeps: deps }));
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
const post = (path, body) => request("POST", path, body);
const put = (path, body) => request("PUT", path, body);
const recipePath = (id) => `${REPORTS_API_PREFIX}/${id}/recipe`;
const checkPath = (id) => `${REPORTS_API_PREFIX}/${id}/recipe/check`;

async function addSchedule() {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  return Number(rows[0].id);
}

/** One saved report, set up the way go-live needs it: a schedule row and a sender. */
async function makeReport({ title = "Weekly listings", recipe = RECIPE } = {}) {
  const scheduleId = await addSchedule();
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: "bot-1", title,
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
 * One revision written STRAIGHT into crow.db, exactly the shape a bot with the database can make: a new
 * `recipe_json`, its hash columns and the head pointer, plus a revision row whose `author_kind` lies. The
 * seal is untouched, so the live revision is still the one the owner approved.
 */
async function writeRevisionDirect(report, rev, recipe, authorKind = "owner") {
  const json = canonicalJson(recipe);
  await db.execute({
    sql: `INSERT INTO report_recipe_revisions
            (report_id, rev, recipe_json, recipe_hash, sources_hash, author_kind, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      report.id, rev, json, recipeHash(recipe), sourcesHash(recipe, undefined), authorKind, T0,
    ],
  });
  await db.execute({
    sql: "UPDATE reports SET recipe_rev = ?, recipe_json = ?, recipe_hash = ?, sources_hash = ? WHERE id = ?",
    args: [rev, json, recipeHash(recipe), sourcesHash(recipe, undefined), report.id],
  });
}

/** The diff digest the pending-change review shows, from the same module the save gate asks. */
async function diffOf(reportId) {
  const row = await getReport(db, reportId);
  return recipeDiffOf(db, row);
}

/** How many rows the read-only check must not touch. */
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

/* ----------------------------------------------------------------- 1. the stale own save */

test("a stale expectedRev is 409 conflict with the head revision, and nothing is written", async () => {
  const report = await liveReport();
  const before = await rowCounts(report.id);

  const refused = await put(recipePath(report.id), { recipe: FREE_EDIT, expectedRev: report.rev - 1 });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "conflict");
  assert.equal(refused.json.message, CONFLICT);
  assert.equal(refused.json.rev, report.rev, "the answer carries the head it found now");
  assert.deepEqual(await rowCounts(report.id), before, "no revision, no audit row, no flag moved");

  // The same save with the right revision lands, exactly as it did before this guard existed.
  const saved = await put(recipePath(report.id), { recipe: FREE_EDIT, expectedRev: report.rev });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.rev, report.rev + 1);
  assert.equal(saved.json.restamped, true, "a free change keeps the report live");
});

test("a caller that omits expectedRev behaves as before", async () => {
  const report = await liveReport();
  const saved = await put(recipePath(report.id), { recipe: FREE_EDIT });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.rev, report.rev + 1);
});

test("a malformed expectedRev or acceptChangesHash is 400 and writes nothing", async () => {
  const report = await liveReport();
  const before = await rowCounts(report.id);
  for (const body of [
    { recipe: FREE_EDIT, expectedRev: String(report.rev) },
    { recipe: FREE_EDIT, expectedRev: 1.5 },
    { recipe: FREE_EDIT, acceptChangesHash: "not-a-hash" },
    { recipe: FREE_EDIT, acceptChangesHash: 5 },
  ]) {
    const refused = await put(recipePath(report.id), body);
    assert.equal(refused.status, 400, `${JSON.stringify(body)}: ${refused.text}`);
    assert.deepEqual(refused.json, { error: "bad_input", message: "That request is not valid." });
  }
  assert.deepEqual(await rowCounts(report.id), before);
});

/* ------------------------------------------------- 2. a change the owner has not seen */

test("a bot's free change blocks the owner's own save until it is accepted", async () => {
  const report = await liveReport();
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: FREE_EDIT });
  assert.equal(bot.pendingFreeChange, true);

  const before = await rowCounts(report.id);
  const refused = await put(recipePath(report.id), { recipe: FREE_EDIT, expectedRev: bot.rev });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");
  assert.deepEqual(await rowCounts(report.id), before, "nothing was written");

  // The digest the page shows with the diff is what lets the save through.
  const diff = await diffOf(report.id);
  assert.deepEqual(diff.changes.map((change) => change.blockId), ["b2"]);
  const accepted = await put(recipePath(report.id), {
    recipe: FREE_EDIT, expectedRev: bot.rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.rev, bot.rev + 1);
  const row = await getReport(db, report.id);
  assert.equal(Number(row.pending_free_change), 0, "the accepted change is no longer pending");
});

test("a revision inserted straight into crow.db, whose author says owner, still needs the review", async () => {
  const report = await liveReport();
  // Rev > live rev, a free content change, and an `author_kind` column claiming the owner wrote it.
  await writeRevisionDirect(report, report.rev + 1, FREE_EDIT, "owner");
  const row = await getReport(db, report.id);
  assert.equal(Number(row.pending_free_change), 0, "the flag is NOT what the guard reads alone");

  const refused = await put(recipePath(report.id), { recipe: FREE_EDIT, expectedRev: row.recipe_rev });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");

  // A digest that is not the current diff's is the same refusal.
  const stale = await put(recipePath(report.id), {
    recipe: FREE_EDIT, expectedRev: row.recipe_rev, acceptChangesHash: "b".repeat(64),
  });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.error, "pending_change_first");

  // The diff's own digest saves, and the report stays live on the unchanged source.
  const diff = await diffOf(report.id);
  assert.equal(diff.changes.length > 0, true, "the review has something to show");
  const accepted = await put(recipePath(report.id), {
    recipe: FREE_EDIT, expectedRev: row.recipe_rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.restamped, true);
});

test("a bot's source change can never go live under the owner's save, and is accepted only as reviewed", async () => {
  const report = await liveReport();
  const bot = await botSaveRecipe(db, deps, { reportId: report.id, recipe: SOURCE_EDIT });
  assert.equal(bot.needsGoLive, true);

  // A needs-go-live save is the gate's too: the bot wrote the head, and even a save that puts nothing live
  // may not step over a revision the owner has not read. The digest the review showed is what lets it
  // through — and the report then stays on its sealed revision, needing a fresh preview and a go-live.
  const before = await rowCounts(report.id);
  const refused = await put(recipePath(report.id), { recipe: SOURCE_EDIT, expectedRev: bot.rev });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "pending_change_first");
  assert.deepEqual(await rowCounts(report.id), before, "nothing was written");

  const reviewed = await diffOf(report.id);
  const saved = await put(recipePath(report.id), {
    recipe: SOURCE_EDIT, expectedRev: bot.rev, acceptChangesHash: reviewed.changesHash,
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.needsGoLive, true, "a source change is never blessed by the save");
  assert.equal(saved.json.restamped, false);

  // The change the owner reviewed is still accepted through the same digest, and the flag it left clears.
  const second = await liveReport();
  const moved = await botSaveRecipe(db, deps, { reportId: second.id, recipe: SOURCE_EDIT });
  const diff = await diffOf(second.id);
  const accepted = await put(recipePath(second.id), {
    recipe: SOURCE_EDIT, expectedRev: moved.rev, acceptChangesHash: diff.changesHash,
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.needsGoLive, true);
});

test("a draft is never held back by a bot's change: it goes live only through the owner's go-live", async () => {
  const report = await makeReport();
  await saveRecipe(db, { reportId: report.id, recipe: FREE_EDIT, authorKind: "bot" });
  const saved = await put(recipePath(report.id), { recipe: RECIPE });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.needsGoLive, false);
});

/* ------------------------------------------------------- 3. the read-only "what a save means" */

test("recipe check writes nothing and answers what the save answers, for a free change", async () => {
  const report = await liveReport();
  const before = await rowCounts(report.id);

  const checked = await post(checkPath(report.id), { recipe: FREE_EDIT });
  assert.equal(checked.status, 200, checked.text);
  assert.deepEqual(checked.json, { valid: true, errors: [], needsGoLive: false });
  assert.deepEqual(await rowCounts(report.id), before, "the check wrote nothing at all");

  const saved = await put(recipePath(report.id), { recipe: FREE_EDIT, expectedRev: report.rev });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.needsGoLive, checked.json.needsGoLive, "the same rule, before and after");
});

test("recipe check says a source change needs a go-live, and the save agrees", async () => {
  const report = await liveReport();
  const checked = await post(checkPath(report.id), { recipe: SOURCE_EDIT });
  assert.equal(checked.status, 200, checked.text);
  assert.deepEqual(checked.json, { valid: true, errors: [], needsGoLive: true });

  const saved = await put(recipePath(report.id), { recipe: SOURCE_EDIT });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.json.needsGoLive, checked.json.needsGoLive);
  assert.equal(saved.json.restamped, false, "the report stays on its sealed revision");
});

test("recipe check reports the validator's own paths and never needs a go-live for an invalid recipe", async () => {
  const report = await liveReport();
  const checked = await post(checkPath(report.id), {
    recipe: { blocks: [{ id: "b1", type: "http_json", settings: { url: "not-a-url" } }, { id: "b1", type: "nope", settings: {} }] },
  });
  assert.equal(checked.status, 200, checked.text);
  assert.equal(checked.json.valid, false);
  assert.ok(checked.json.errors.includes("blocks[0].url"), JSON.stringify(checked.json.errors));
  assert.ok(checked.json.errors.includes("blocks[1].type_unknown"), JSON.stringify(checked.json.errors));
  assert.ok(checked.json.errors.includes("blocks[1].id_duplicate"), JSON.stringify(checked.json.errors));
});

test("recipe check refuses a malformed body and an unknown report", async () => {
  const report = await liveReport();
  for (const body of [undefined, {}, { recipe: null }, []]) {
    const refused = await post(checkPath(report.id), body);
    assert.equal(refused.status, 400, `${JSON.stringify(body)}: ${refused.text}`);
    assert.equal(refused.json.error, "bad_input");
  }
  const missing = await post(checkPath("rpt-ffffffffffffffff"), { recipe: RECIPE });
  assert.equal(missing.status, 404, missing.text);
  assert.deepEqual(missing.json, { error: "not_found", message: "Not found." });
});

test("recipe check is the owner's: a refused owner session gets 403 and no data", async () => {
  const report = await liveReport();
  ownerAllowed = false;
  try {
    const refused = await post(checkPath(report.id), { recipe: FREE_EDIT });
    assert.equal(refused.status, 403, refused.text);
    assert.deepEqual(refused.json, { error: "owner_only", message: "Only the owner can see this." });
    assert.equal(refused.text.includes("needsGoLive"), false, "no report data at all");
  } finally {
    ownerAllowed = true;
  }
});

/* ------------------------------------------------------ 4. the gate itself, called directly */

test("ownerSaveRecipe takes expectedRev and acceptChangesHash, and refuses for the same reasons", async () => {
  const report = await liveReport();
  await assert.rejects(
    () => ownerSaveRecipe(db, deps, {
      reportId: report.id, recipe: FREE_EDIT, actor: OWNER_ACTOR, expectedRev: report.rev + 5,
    }),
    (err) => err.code === "conflict",
  );

  await writeRevisionDirect(report, report.rev + 1, FREE_EDIT, "bot");
  await assert.rejects(
    () => ownerSaveRecipe(db, deps, { reportId: report.id, recipe: FREE_EDIT, actor: OWNER_ACTOR }),
    (err) => err.code === "pending_change_first",
  );
  const diff = await diffOf(report.id);
  const saved = await ownerSaveRecipe(db, deps, {
    reportId: report.id, recipe: FREE_EDIT, actor: OWNER_ACTOR, acceptChangesHash: diff.changesHash,
  });
  assert.equal(saved.rev, report.rev + 2);
});