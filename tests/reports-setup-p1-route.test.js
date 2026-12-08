/**
 * Report setup P1, part 3: the writes behind the page, through the REAL owner route.
 *
 *   - the schedule the picker makes is stored by `PUT /dashboard/api/reports/:id/schedule` (the one writer
 *     of a report's `schedules` row), the page then reads it back in words, and a live report is paused by
 *     that write — which is what the picker warns about before the save;
 *   - `DELETE /dashboard/api/reports/:id` removes the report and its own schedule row (the Remove area's
 *     button posts exactly this path).
 *
 * Plus the read the go-live leans on: an `empty` preview is a usable one (the page and `approveGoLive`
 * agree), and a failed one says why. That read is `dashboard/panels/project-reports/data.js` over real
 * rows, so the page and the go-live path are proven against the same table.
 *
 * Harness: a scratch crow.db built by init-db, an ephemeral express app with the dashboard's real CSRF
 * middleware and the real reports API router, and the real report store. Nothing touches ~/.crow.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const root = mkdtempSync(join(tmpdir(), "reports-setup-p1-route-"));
process.env.CROW_DATA_DIR = root;
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "tasks.db");
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";
process.env.PIBOT_PI_CLI = "/nonexistent/pi-never-spawned-by-this-file.js";
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;

const { default: express } = await import("express");
const { createDbClient } = await import("../servers/db.js");
const { csrfMiddleware } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { reportsApiRouter, REPORTS_API_PREFIX } = await import("../servers/gateway/routes/reports-api.js");
const { SETTINGS_CHANGED_PAUSE_REASON } = await import("../servers/gateway/reports/approvals.js");
const { scheduleToCron } = await import("../servers/shared/report-schedule.js");
const { describeCron } = await import("../servers/shared/schedule-words.js");
const { loadReportPage } = await import("../servers/gateway/dashboard/panels/project-reports/data.js");
const { projectReportPageHtml } = await import("../servers/gateway/dashboard/panels/project-reports/html.js");
const { t } = await import("../servers/gateway/dashboard/shared/i18n.js");
const { csrfTokenFor } = await import("./helpers/csrf-token.mjs");
const { cronNext } = await import("../servers/shared/schedule-core.js");

const OWNER = "owner-local-password-session";
const PROJECT = { id: 1, slug: "garden", name: "Garden" };
const ZONE = "America/Chicago";
/** The clock every assertion about a stored window runs on (Monday 26 October 2026, 15:00 UTC). */
const T0 = Date.parse("2026-10-26T15:00:00.000Z");

let db;
let server;
let base;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  db = createDbClient();
  await db.execute({
    sql: "INSERT INTO project_spaces (id, slug, name, type, status, archived_at) VALUES (?, ?, ?, 'general', 'active', NULL)",
    args: [PROJECT.id, PROJECT.slug, PROJECT.name],
  });

  const app = express();
  // The real router decides everything; the owner rule alone is stubbed to "this is the owner", which is
  // tested on its own by tests/reports-api.test.js.
  const dash = express.Router();
  dash.use("/dashboard", csrfMiddleware);
  dash.use(reportsApiRouter((req, res, next) => next(), {
    openDb: () => createDbClient(),
    ownerCheck: async () => true,
    approvalsDeps: { now: () => T0 },
  }));
  app.use(dash);
  server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = "http://127.0.0.1:" + server.address().port;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
  try { db?.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

/** One request as the owner's own client: the session cookie and its server-bound CSRF token. */
function call(method, path, body) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path,
      headers: {
        cookie: "crow_session=" + OWNER,
        "x-crow-csrf": csrfTokenFor(OWNER),
        ...(payload === null ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
      },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload === null ? undefined : payload);
  });
}

let seq = 0;

/** One report row, as the store writes it (no recipe needed for a schedule or a delete). */
async function makeReport({ status = "draft", title = "Weekly listings" } = {}) {
  const id = "rpt-" + String(++seq).padStart(16, "0");
  await db.execute({
    sql: `INSERT INTO reports (id, project_id, owner, bot_id, title, status, recipe_json, recipe_rev,
            delivery_mode, comment_tier_default, comment_visibility, ai_commentary, created_at, updated_at)
          VALUES (?, ?, 'owner', 'casa', ?, ?, '{"blocks":[]}', 1, 'email_link', 'c', 'own', 0, 1, 1)`,
    args: [id, PROJECT.id, title, status],
  });
  return id;
}

/** The report's own schedule row, or null. */
async function scheduleRowOf(reportId) {
  const { rows } = await db.execute({
    sql: "SELECT * FROM schedules WHERE task = ? ORDER BY id",
    args: [`report:${reportId}`],
  });
  return rows[0] ?? null;
}

const schedulePath = (id) => `${REPORTS_API_PREFIX}/${encodeURIComponent(id)}/schedule`;
const reportPath = (id) => `${REPORTS_API_PREFIX}/${encodeURIComponent(id)}`;

/* ------------------------------------------------- the picker's cron, stored */

test("each form the picker makes is stored by the owner route, and the page reads it back", async () => {
  const forms = [
    { every: "day", time: "08:15" },
    { every: "weekdays", time: "18:30" },
    { every: "week", days: ["mon", "wed", "fri"], time: "07:00" },
    { every: "month", dayOfMonth: 15, time: "13:00" },
  ];
  for (const form of forms) {
    const id = await makeReport();
    const built = scheduleToCron({ ...form, tz: "Europe/Madrid" });
    assert.equal(built.ok, true);
    const res = await call("PUT", schedulePath(id), { cron: built.cron, tz: built.tz });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.headers?.["cache-control"], undefined, "the route answers JSON, not a page");
    assert.equal(res.json.report.status, "draft", "a draft is not paused by its own schedule");

    // The row the report points at holds exactly what the picker made.
    const row = await scheduleRowOf(id);
    assert.ok(row, `${built.cron}: the row is there`);
    assert.equal(row.cron_expression, built.cron);
    assert.equal(row.tz, "Europe/Madrid");
    assert.equal(Number(row.enabled), 1);
    assert.equal(row.next_run, new Date(cronNext(built.cron, built.tz, T0)).toISOString());
    const { rows } = await db.execute({ sql: "SELECT schedule_id FROM reports WHERE id = ?", args: [id] });
    assert.equal(Number(rows[0].schedule_id), Number(row.id), "and the report points at it");

    // The page then words that cron, shows the next three runs and picks the same form back.
    const view = await loadReportPage(db, { project: PROJECT, reportId: id, viewer: "owner", now: T0 });
    assert.ok(view, `${built.cron}: the page reads`);
    assert.equal(view.report.schedule.cron, built.cron);
    assert.equal(view.report.schedule.tz, "Europe/Madrid");
    assert.equal(view.report.schedule.nextRuns.length, 3, `${built.cron}: three next runs`);
    for (const run of view.report.schedule.nextRuns) {
      assert.ok(Date.parse(run.iso) > T0, "each one is ahead of now");
      const previous = Date.parse(run.iso);
      assert.ok(previous > 0);
    }
    // ... in ascending order, one cron step apart.
    const at = view.report.schedule.nextRuns.map((run) => Date.parse(run.iso));
    assert.ok(at[0] < at[1] && at[1] < at[2], `${built.cron}: newest first would be wrong`);

    const html = projectReportPageHtml(view, "en");
    const section = html.slice(html.indexOf('id="schedule"'), html.indexOf('id="settings"'));
    assert.ok(section.includes(describeWords(built.cron)), `${built.cron}: the words are on the page`);
    assert.equal((section.match(/class="rp-next-run"/g) || []).length, 3, "and the three runs");
  }
});

/** The words `describeCron` gives a cron: the same module the page renders with. */
function describeWords(cron) {
  return describeCron(cron, "en");
}

test("saving the schedule of a live report pauses it, which is what the picker warns about", async () => {
  const id = await makeReport({ status: "live" });
  const first = await call("PUT", schedulePath(id), { cron: "0 9 * * 1", tz: ZONE });
  assert.equal(first.status, 200, first.text);
  // A second write with a different time moves the schedule of a live report, and pauses it.
  const moved = await call("PUT", schedulePath(id), { cron: "30 18 * * 1-5", tz: ZONE });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.json.report.status, "paused");
  assert.equal(moved.json.report.pause_reason, SETTINGS_CHANGED_PAUSE_REASON);
  // The page shows the warning BEFORE the save, and the pause reason after it.
  const before = projectReportPageHtml(
    await loadReportPage(db, { project: PROJECT, reportId: await makeReport({ status: "live" }), viewer: "owner", now: T0 }),
    "en",
  );
  assert.ok(before.includes(t("projectReports.schedule.liveWarning", "en")));
  const after = await loadReportPage(db, { project: PROJECT, reportId: id, viewer: "owner", now: T0 });
  assert.equal(after.report.status, "paused");
  assert.ok(!projectReportPageHtml(after, "en").includes(t("projectReports.schedule.liveWarning", "en")),
    "a paused report carries no live warning");
});

test("the schedule route still refuses what it always refused", async () => {
  const id = await makeReport();
  const badCron = await call("PUT", schedulePath(id), { cron: "not a cron", tz: ZONE });
  assert.equal(badCron.status, 400, badCron.text);
  assert.equal(badCron.json.error, "bad_input");
  const badTz = await call("PUT", schedulePath(id), { cron: "0 9 * * *", tz: "Mars/Olympus" });
  assert.equal(badTz.status, 400, badTz.text);
  assert.equal(await scheduleRowOf(id), null, "nothing was written");
});

/* -------------------------------------------------------------- the delete */

test("the delete route removes the report and its own schedule row", async () => {
  const id = await makeReport({ title: "A report to remove" });
  assert.equal((await call("PUT", schedulePath(id), { cron: "0 9 * * *", tz: ZONE })).status, 200);
  const row = await scheduleRowOf(id);
  assert.ok(row, "the schedule is there to go with it");

  const gone = await call("DELETE", reportPath(id), {});
  assert.equal(gone.status, 200, gone.text);
  assert.equal(gone.json.ok, true);
  assert.ok(Object.hasOwn(gone.json, "artifactId"), "the answer names the artifact, which stays with the project");

  const reports = await db.execute({ sql: "SELECT id FROM reports WHERE id = ?", args: [id] });
  assert.equal(reports.rows.length, 0, "the report is gone");
  assert.equal(await scheduleRowOf(id), null, "and its schedule row with it");
  // A repeated delete is the same answer the page words as "already gone".
  const again = await call("DELETE", reportPath(id), {});
  assert.equal(again.status, 404);
  assert.equal(again.json.error, "not_found");
});

test("the delete route refuses a live report, so 'Pause it first' is true, and touches nothing", async () => {
  const id = await makeReport({ status: "live", title: "A live report" });
  const refused = await call("DELETE", reportPath(id), {});
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.json.error, "report_live");
  const kept = await db.execute({ sql: "SELECT id, status FROM reports WHERE id = ?", args: [id] });
  assert.equal(kept.rows.length, 1, "the live report is still there");
  assert.equal(kept.rows[0].status, "live");
  // The same report, once it is no longer live, is removed as before.
  await db.execute({ sql: "UPDATE reports SET status = 'paused' WHERE id = ?", args: [id] });
  const gone = await call("DELETE", reportPath(id), {});
  assert.equal(gone.status, 200, gone.text);
});

/* ------------------------------------------- the preview the page's go-live uses */

/** One preview run of a report, at the revision the report holds now. */
async function previewRun(reportId, { runId, status, recipeRev = 1, blockLog = null, errorText = null }) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, late, started_at, ended_at,
            status, recipe_rev, block_log_json, error_text, created_at)
          VALUES (?, ?, 'preview', 'owner', 0, 1, 2, ?, ?, ?, ?, 1)`,
    args: [runId, reportId, status, recipeRev, blockLog == null ? null : JSON.stringify(blockLog), errorText],
  });
}

test("an empty preview is the page's usable preview, so it can go live with the sentence shown", async () => {
  const id = await makeReport();
  const runId = "rrn-0000000000000001";
  await previewRun(id, { runId, status: "empty", blockLog: { items: 0, sourceErrors: [] } });
  const view = await loadReportPage(db, { project: PROJECT, reportId: id, viewer: "owner", now: T0 });
  assert.deepEqual(view.report.preview, { runId, status: "empty" },
    "the page takes the empty preview the go-live path also accepts");
  assert.equal(view.report.previewFailure, null, "an empty preview is not a failure");
  const html = projectReportPageHtml(view, "en");
  assert.ok(html.includes(t("projectReports.preview.empty", "en")), "the sentence is on the page");
  assert.match(html, new RegExp(`data-rp-preview="${runId}"`));
  assert.match(html, /data-rp-action="go-live"/, "and the go-live is offered");
});

test("a failed preview says why, and is not one to go live with", async () => {
  const sourceFailed = await makeReport();
  await previewRun(sourceFailed, {
    runId: "rrn-0000000000000002",
    status: "failed",
    blockLog: { items: 0, sourceErrors: [{ source: "https://example.com/items.xml", message: "timed out" }] },
    errorText: "Couldn't reach https://example.com/items.xml.",
  });
  const sourceView = await loadReportPage(db, { project: PROJECT, reportId: sourceFailed, viewer: "owner", now: T0 });
  assert.equal(sourceView.report.preview, null, "a failed preview is not usable");
  assert.equal(sourceView.report.previewFailure.code, "sources", "the run names a source as the reason");
  assert.match(sourceView.report.previewFailure.text, /reach https:\/\/example\.com\/items\.xml/);
  const sourceHtml = projectReportPageHtml(sourceView, "en");
  assert.ok(sourceHtml.includes(t("projectReports.preview.failedSources", "en")));
  assert.ok(sourceHtml.includes(t("projectReports.preview.checkSources", "en")), "Check the sources is offered");
  assert.ok(sourceHtml.includes('href="#recipe"'), "and it goes to the recipe's blocks");
  assert.ok(sourceHtml.includes('data-rp-preview-failed="1"'), "the page knows the go-live would be refused");

  // A run that never got going says that instead, and carries no source to blame.
  const runFailed = await makeReport();
  await previewRun(runFailed, {
    runId: "rrn-0000000000000003",
    status: "failed",
    blockLog: { items: 0, sourceErrors: [] },
    errorText: "The saved revision for this preview is missing.",
  });
  const runView = await loadReportPage(db, { project: PROJECT, reportId: runFailed, viewer: "owner", now: T0 });
  assert.equal(runView.report.previewFailure.code, "run_failed");
  const runHtml = projectReportPageHtml(runView, "en");
  assert.ok(runHtml.includes(t("projectReports.preview.failed", "en")));
  assert.ok(!runHtml.includes(t("projectReports.preview.failedSources", "en")));
});

test("a preview of an older revision is neither usable nor a failure", async () => {
  const id = await makeReport();
  await previewRun(id, { runId: "rrn-0000000000000004", status: "failed", recipeRev: 0, errorText: "old" });
  const view = await loadReportPage(db, { project: PROJECT, reportId: id, viewer: "owner", now: T0 });
  assert.equal(view.report.preview, null, "a preview of another revision approves nothing");
  assert.equal(view.report.previewFailure, null, "and it says nothing about this one");
  const html = projectReportPageHtml(view, "en");
  assert.ok(!html.includes("data-rp-preview-failed"), "the page claims no failed preview");
});