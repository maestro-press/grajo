// Dashboard mode for reports: `delivery_mode: "dashboard"` (a report the owner opens and refreshes by
// hand — never scheduled, never mailed, no recipients) and the four refusals that go with it.
//
// Harness: a real init-db'd scratch crow.db copied per test (CROW_DATA_DIR under a temp dir, so nothing can
// touch a real Crow data dir), the real artifacts bundle modules from this repo's bundle folder with a
// local blob store (the same harness tests/reports-artifact-bridge.test.js uses), a fixed keychain seed
// injected through the approvals deps, and go-live through the approvals module's own `approveGoLive`. The
// 13-chart cases run the REAL executor (`runRecipe`) with a `workspace_file` source in a temp workspace, so
// the limit is measured where a run measures it (`blocks/run-recipe.js`'s `assembleDocument` call).
//
// The renderer applies the chart cap a SECOND time when a version is written, and only when the Design kit
// is installed (`bundles/artifacts/server/render.js`: without a kit every fence stays code). The last
// section here covers that second door with a STUB kit (a real kit would need the renderer container), so a
// dashboard's thirteen charts are refused nowhere while a delivered report's are still refused twice.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "reports-dashboard-"));
// The scratch home and its secrets dir, captured HERE and never re-read from process.env at cleanup time:
// code under test can repoint CROW_HOME, and a cleanup must delete what this file made (tests/helpers/safe-rm.js).
const HOME = join(root, "home");
const SECRETS = join(HOME, "secrets");
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = HOME;
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (file) => import(pathToFileURL(join(BUNDLE, file)).href);

const { createDbClient } = await import("../servers/db.js");
const {
  DELIVERY_MODES, REPORT_LIVE, approveGoLive, approveRecipient, isDashboard, isLive, proposeRecipient,
  revokeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const {
  ensureReportArtifact, makeWriteVersion, writeRunVersion,
} = await import("../servers/gateway/reports/artifact-bridge.js");
const { DASHBOARD_DELIVERY_MODE, isDashboardMode } = await import(
  "../servers/gateway/reports/delivery-mode.js");
const { deliver } = await import("../servers/gateway/reports/delivery.js");
const { setReportSchedule } = await import("../servers/gateway/reports/schedule-set.js");
const { clearReportSchedule } = await import("../servers/gateway/reports/schedule-clear.js");
const {
  DASHBOARD_SPECS_PER_VERSION, DOCUMENT_LIMITS, TOO_LARGE_DASHBOARD_TEXT, TOO_LARGE_TEXT, countSpecFences,
  documentLimitsFor,
} = await import("../servers/gateway/reports/document.js");
const { runRecipe } = await import("../servers/gateway/reports/blocks/run-recipe.js");
const {
  NOT_LIVE_TEXT, getRun, startRun,
} = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const {
  createReport, getReport, getState, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { SENDER_SEAL_KEY } = await import("../servers/gateway/reports/sender-seal.js");
const { approvedSenderAccount } = await import("../servers/gateway/reports/source-approvals.js");
const { PRIVATE_DELIVERY_MODES, privateViolation, reportIsPrivate } = await import(
  "../servers/gateway/reports/private-only.js");
const { publicLinkFor } = await import("../servers/gateway/reports/links.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");

const bundleStore = await bundleImport("store.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createBlobStore } = await bundleImport("blob-store-minio.js");
const bundleLimits = await bundleImport("limits.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 5);
const PROJECT = 7;
const T0 = 1_700_000_000_000;
const SLUG = "weekly-listings";
const EMPTY_RECIPE = Object.freeze({ blocks: [] });

const open = [];
let copied = 0;

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmScratch(root);
});

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

/* ------------------------------------------------------------------- the harness */

async function freshDb() {
  const dir = join(root, "t" + (++copied));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

/** The artifacts runtime the bridge takes: the real bundle modules and a real local blob store. */
async function runtime(db) {
  await initArtifactsTables(db);
  const dataDir = join(root, "blobs", String(++copied));
  mkdirSync(dataDir, { recursive: true });
  const blobs = await createBlobStore(db, dataDir, { forceKind: "local" });
  return { store: bundleStore, initArtifactsTables, blobs, markdownBlocks, limits: bundleLimits.LIMITS };
}

/** The approvals deps: the seal seed, the clock, a sender reader, and the run rows go-live reads. */
function approvalsDeps(over = {}) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
    getRun: async () => null,
    // A reader that answers "no" on purpose: a dashboard must not need one at all.
    senderReady: async () => false,
    getSecrets: () => [],
    ...over,
  };
}

const rowsOf = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

const artifactVersionCount = async (db, artifactId) => Number(
  (await rowsOf(db, "SELECT COUNT(*) AS n FROM artifact_versions WHERE artifact_id = ?", [artifactId]))[0]?.n ?? 0,
);

const artifactCount = async (db) => Number(
  (await rowsOf(db, "SELECT COUNT(*) AS n FROM artifacts"))[0]?.n ?? 0,
);

const scheduleCount = async (db) => Number(
  (await rowsOf(db, "SELECT COUNT(*) AS n FROM schedules"))[0]?.n ?? 0,
);

const recipientCount = async (db, reportId) => Number(
  (await rowsOf(db, "SELECT COUNT(*) AS n FROM report_recipients WHERE report_id = ?", [reportId]))[0]?.n ?? 0,
);

const sendRowCount = async (db, reportId) => Number(
  (await rowsOf(db, "SELECT COUNT(*) AS n FROM report_sends WHERE report_id = ?", [reportId]))[0]?.n ?? 0,
);

async function addScheduleRow(db, { cron = "0 7 * * 1", tz = "Europe/Berlin" } = {}) {
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', ?, ?)",
    args: [cron, tz],
  });
  const [row] = await rowsOf(db, "SELECT last_insert_rowid() AS id");
  return Number(row.id);
}

/** One saved report at revision 1 with the settings a go-live needs (minus the sender, for a dashboard). */
async function savedReport(db, over = {}) {
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings",
  });
  const saved = await saveRecipe(db, { reportId: id, recipe: EMPTY_RECIPE, authorKind: "owner" });
  if (Object.keys(over).length) await updateReportColumns(db, id, over);
  return { id, rev: saved.rev };
}

/** A live dashboard: the artifact first (as production does), then the owner's go-live over it. */
async function liveDashboard(db, rt, { title = "Ops dashboard" } = {}) {
  const report = await savedReport(db, { delivery_mode: DASHBOARD_DELIVERY_MODE, title });
  const artifactId = await ensureReportArtifact(db, { artifacts: rt }, await getReport(db, report.id));
  const runs = {
    "prv-1": { id: "prv-1", reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev },
  };
  const deps = approvalsDeps({ getRun: async (_db, runId) => runs[runId] ?? null });
  await approveGoLive(db, deps, { reportId: report.id, previewRunId: "prv-1", actor: OWNER });
  return { id: report.id, artifactId, rev: report.rev, deps };
}

/** The owner's file list, written the way the CLI writes it (a real 0700 dir and a 0600 file). */
function setPrivateList(entries) {
  mkdirSync(SECRETS, { recursive: true });
  chmodSync(SECRETS, 0o700);
  const file = reportsPrivatePath(HOME);
  writeFileSync(file, JSON.stringify({ projects: entries }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

function clearPrivateList() {
  rmScratch(SECRETS);
}

/* ----------------------------------------------------- the mode, and the words it adds */

test("dashboard is a delivery mode, and only ever the exact word", () => {
  assert.ok(DELIVERY_MODES.includes(DASHBOARD_DELIVERY_MODE));
  assert.equal(DASHBOARD_DELIVERY_MODE, "dashboard");
  for (const mode of ["email_full", "email_link", "both", "crow_only"]) {
    assert.ok(DELIVERY_MODES.includes(mode), mode);
  }
  assert.equal(isDashboardMode("dashboard"), true);
  for (const not of ["Dashboard", " dashboard", "dashboard ", "DASHBOARD", "", null, undefined, 0]) {
    assert.equal(isDashboardMode(not), false, JSON.stringify(not));
  }
  assert.equal(isDashboard({ delivery_mode: "dashboard" }), true);
  assert.equal(isDashboard({ deliveryMode: "dashboard" }), true, "a live set spells it camelCase");
  assert.equal(isDashboard({ delivery_mode: "email_link" }), false);
  assert.equal(isDashboard(null), false);
  // A private project may carry a dashboard: it is opened inside Crow and mints no public link.
  assert.ok(PRIVATE_DELIVERY_MODES.includes("dashboard"));
});

/* ------------------------------------------------------------------- no schedule */

test("setting a schedule on a dashboard is refused with dashboard_no_schedule and writes nothing", async () => {
  const db = await freshDb();
  const row = await savedReport(db, { delivery_mode: "dashboard" });

  await assert.rejects(
    () => setReportSchedule(db, approvalsDeps(), {
      reportId: row.id, cron: "0 7 * * 1", tz: "Europe/Berlin", actor: OWNER,
    }),
    (err) => {
      assert.equal(err.code, "dashboard_no_schedule");
      return true;
    },
  );
  assert.equal(await scheduleCount(db), 0, "no schedules row was made");
  const after = await getReport(db, row.id);
  assert.equal(after.schedule_id, null, "and the report still points at no schedule");
});

test("a schedule-triggered run of a dashboard is refused with dashboard_no_schedule", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  const row = await savedReport(db, { delivery_mode: "dashboard" });

  // The queue's own door: no run row is written at all.
  await assert.rejects(
    () => startRun(db, { now: () => T0 }, {
      reportId: row.id, trigger: "schedule", requestedBy: "schedule", scheduledFor: T0,
    }),
    (err) => err.code === "dashboard_no_schedule",
  );
  assert.equal((await rowsOf(db, "SELECT COUNT(*) AS n FROM report_runs"))[0].n, 0, "no run row");
  // ...and `manual` and `preview` are the two triggers it does have.
  const manual = await startRun(db, { now: () => T0 }, {
    reportId: row.id, trigger: "manual", requestedBy: "owner",
  });
  assert.match(manual.runId, /^rrn-[0-9a-f]{16}$/);
  const preview = await startRun(db, { now: () => T0 }, {
    reportId: row.id, trigger: "preview", requestedBy: "owner",
  });
  assert.match(preview.runId, /^rrn-[0-9a-f]{16}$/);

  // The version write's own door refuses it too, before any artifact is made or a version written.
  const draftRow = await getReport(db, row.id);
  await assert.rejects(
    () => writeRunVersion(db, { artifacts: rt }, {
      report: draftRow,
      run: { id: "rrn-0000000000000001", trigger: "schedule", late: 0, createdAt: T0 },
      source: { markdown: "# Ops dashboard\n\n- one", title: "Ops dashboard" },
    }),
    (err) => err.code === "dashboard_no_schedule",
  );
  assert.equal(await artifactCount(db), 0, "no artifact was made for the refused write");
});

/* ------------------------------------------------------------------ no recipients */

test("adding a recipient to a dashboard is refused with dashboard_no_recipients", async () => {
  const db = await freshDb();
  const row = await savedReport(db, { delivery_mode: "dashboard" });

  for (const proposedBy of ["owner", "bot:bot-1"]) {
    await assert.rejects(
      () => proposeRecipient(db, approvalsDeps(), {
        reportId: row.id, address: "alex@example.com", proposedBy,
      }),
      (err) => {
        assert.equal(err.code, "dashboard_no_recipients", proposedBy);
        return true;
      },
    );
  }
  assert.equal(await recipientCount(db, row.id), 0, "and no row was written");

  // A row that reached a dashboard some other way (a direct insert) is not approvable either.
  await db.execute({
    sql: `INSERT INTO report_recipients (id, report_id, address, state, proposed_by, created_at)
          VALUES ('rrc-00000000000000a1', ?, 'alex@example.com', 'proposed', 'owner', ?)`,
    args: [row.id, T0],
  });
  await assert.rejects(
    () => approveRecipient(db, approvalsDeps(), { recipientId: "rrc-00000000000000a1", actor: OWNER }),
    (err) => err.code === "dashboard_no_recipients",
  );
});

/* ---------------------------------------------------------- switching INTO the mode */

test("switching a report with a schedule into dashboard mode is refused, and allowed once the schedule is cleared", async () => {
  const db = await freshDb();
  const report = await savedReport(db);
  const scheduleId = await addScheduleRow(db);
  await updateReportColumns(db, report.id, { schedule_id: scheduleId, delivery_mode: "email_link" });

  await assert.rejects(
    () => updateSettings(db, approvalsDeps(), {
      reportId: report.id, settings: { delivery_mode: "dashboard" }, actor: OWNER,
    }),
    (err) => {
      assert.equal(err.code, "dashboard_has_schedule");
      return true;
    },
  );
  assert.equal((await getReport(db, report.id)).delivery_mode, "email_link", "nothing was written");

  // The owner clears it first, exactly as the refusal says.
  await clearReportSchedule(db, approvalsDeps(), { reportId: report.id, actor: OWNER });
  const switched = await updateSettings(db, approvalsDeps(), {
    reportId: report.id, settings: { delivery_mode: "dashboard" }, actor: OWNER,
  });
  assert.equal(switched.delivery_mode, "dashboard");
});

test("switching a report with an active recipient into dashboard mode is refused, and a revoked one does not block it", async () => {
  const db = await freshDb();
  const report = await savedReport(db, { delivery_mode: "email_link", comment_tier_default: "c" });
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId: report.id, address: "alex@example.com", displayName: "Alex", proposedBy: "owner",
  });
  const approved = await approveRecipient(db, approvalsDeps(), {
    recipientId: proposed.id, actor: OWNER,
  });

  await assert.rejects(
    () => updateSettings(db, approvalsDeps(), {
      reportId: report.id, settings: { delivery_mode: "dashboard" }, actor: OWNER,
    }),
    (err) => {
      assert.equal(err.code, "dashboard_has_recipients");
      return true;
    },
  );
  assert.equal((await getReport(db, report.id)).delivery_mode, "email_link", "nothing was written");

  // A refused or revoked row is nobody being written to: it does not block the switch.
  await revokeRecipient(db, approvalsDeps(), { recipientId: approved.id, actor: OWNER });
  const switched = await updateSettings(db, approvalsDeps(), {
    reportId: report.id, settings: { delivery_mode: "dashboard" }, actor: OWNER,
  });
  assert.equal(switched.delivery_mode, "dashboard");
});

/* ---------------------------------------------------------------- go-live, no sender */

test("a dashboard goes live with no sender account, no schedule and no public origin", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  const { id, artifactId } = await liveDashboard(db, rt);

  const row = await getReport(db, id);
  assert.equal(row.status, REPORT_LIVE);
  assert.equal(row.delivery_mode, "dashboard");
  assert.equal(row.sender_account_id, null, "there is no sender to pick");
  assert.equal(row.schedule_id, null, "and no schedule to resolve");
  assert.equal(await isLive(db, approvalsDeps(), row), true, "the seal verifies over the empty cron and sender");
  assert.match(artifactId, /^art_/);

  // The control: the same world as `email_link` is refused for the sender it does not have (it has a
  // schedule, so that check passes and the sender one is the first to refuse).
  const plain = await savedReport(db, {
    delivery_mode: "email_link", comment_tier_default: "c", schedule_id: await addScheduleRow(db),
  });
  await assert.rejects(
    () => approveGoLive(db, approvalsDeps({
      getRun: async (_db, runId) => (runId === "prv-1"
        ? { id: "prv-1", reportId: plain.id, kind: "preview", status: "ok", recipeRev: plain.rev }
        : null),
    }), { reportId: plain.id, previewRunId: "prv-1", actor: OWNER }),
    (err) => err.code === "sender_not_ready",
    "the same report without the dashboard mode still needs a sender",
  );
});

/* ------------------------------------------- go-live, a sender smuggled into a dashboard row */

test("a dashboard whose row carries an unsealed sender cannot go live", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  const ACCOUNT = "ma-0011223344556677";
  const row = await savedReport(db, { delivery_mode: "dashboard" });
  await ensureReportArtifact(db, { artifacts: rt }, await getReport(db, row.id));
  // A plain column write, never the owner's settings save: `sender_account_id` lives in a bot-writable
  // database, so this is exactly the forged sender no owner ever picked, and no sender seal covers it.
  await updateReportColumns(db, row.id, { sender_account_id: ACCOUNT });
  assert.equal(await getState(db, row.id, SENDER_SEAL_KEY), null, "and no seal names it");

  const deps = approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: row.id, kind: "preview", status: "ok", recipeRev: row.rev }
      : null),
    // Readiness is not the point: this mailbox could send all day and the dashboard still may not carry it.
    senderReady: async () => true,
  });
  await assert.rejects(
    () => approveGoLive(db, deps, { reportId: row.id, previewRunId: "prv-1", actor: OWNER }),
    (err) => err.code === "sender_not_ready",
    "a dashboard needs no sender, so a row that has one was never approved to live",
  );
  const after = await getReport(db, row.id);
  assert.equal(after.status, "draft", "nothing was taken live");
  assert.equal(after.live_seal, null, "no live seal was written over the forged sender");

  // Clearing it (the owner's settings write does this) is what makes the same dashboard go live.
  await updateReportColumns(db, row.id, { sender_account_id: null });
  await approveGoLive(db, deps, { reportId: row.id, previewRunId: "prv-1", actor: OWNER });
  assert.equal((await getReport(db, row.id)).status, REPORT_LIVE);
});

test("making a report a dashboard drops the sender it carried, and the clean dashboard goes live", async () => {
  const db = await freshDb();
  const ACCOUNT = "ma-0011223344556677";
  const report = await savedReport(db, {
    delivery_mode: "email_link", schedule_id: await addScheduleRow(db),
  });
  const ready = approvalsDeps({ senderReady: async () => true });
  await updateSettings(db, ready, {
    reportId: report.id, settings: { sender_account_id: ACCOUNT }, actor: OWNER,
  });
  assert.equal((await getReport(db, report.id)).sender_account_id, ACCOUNT, "the owner's sender is on the row");
  assert.notEqual(await getState(db, report.id, SENDER_SEAL_KEY), null, "and sealed by that save");

  await clearReportSchedule(db, ready, { reportId: report.id, actor: OWNER });
  const switched = await updateSettings(db, ready, {
    reportId: report.id, settings: { delivery_mode: "dashboard" }, actor: OWNER,
  });
  assert.equal(switched.delivery_mode, "dashboard");
  assert.equal(switched.sender_account_id, null, "a dashboard carries no sender at all");
  assert.equal(await getState(db, report.id, SENDER_SEAL_KEY), null, "and no sender seal survives it");

  await approveGoLive(db, approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
      : null),
  }), { reportId: report.id, previewRunId: "prv-1", actor: OWNER });
  assert.equal((await getReport(db, report.id)).status, REPORT_LIVE);
});

test("a title-only save leaves the sender and its seal alone on a row that says dashboard", async () => {
  const db = await freshDb();
  const ACCOUNT = "ma-0011223344556677";
  const report = await savedReport(db, {
    delivery_mode: "email_link", schedule_id: await addScheduleRow(db),
  });
  const ready = approvalsDeps({ senderReady: async () => true });
  await updateSettings(db, ready, {
    reportId: report.id, settings: { sender_account_id: ACCOUNT }, actor: OWNER,
  });
  const sealed = await getState(db, report.id, SENDER_SEAL_KEY);
  assert.notEqual(sealed, null, "the owner's save sealed the sender");

  // The stored row is moved into dashboard mode by a plain column write (a bot can do that; it is not the
  // owner's switch). A save that never names the mode must not act on what the row says: clearing the
  // sender here would stop a live report over a change nobody made through the settings door.
  await updateReportColumns(db, report.id, { delivery_mode: "dashboard" });
  const saved = await updateSettings(db, ready, {
    reportId: report.id, settings: { title: "Weekly listings (renamed)" }, actor: OWNER,
  });
  assert.equal(saved.title, "Weekly listings (renamed)", "the save did what it was asked");
  assert.equal(saved.sender_account_id, ACCOUNT, "and left the sender on the row");
  assert.deepEqual(await getState(db, report.id, SENDER_SEAL_KEY), sealed, "with its seal untouched");
});

test("an email report is unchanged: a ready, sealed sender still counts, and an unsealed one does not", async () => {
  const db = await freshDb();
  const ACCOUNT = "ma-0011223344556677";
  const report = await savedReport(db, {
    delivery_mode: "email_link", schedule_id: await addScheduleRow(db),
  });
  await updateSettings(db, approvalsDeps({ senderReady: async () => true }), {
    reportId: report.id, settings: { sender_account_id: ACCOUNT }, actor: OWNER,
  });
  const deps = (senderReady) => approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
      : null),
    senderReady,
  });

  // The account readiness check is still a check: the sender is sealed, but it cannot send.
  await assert.rejects(
    () => approveGoLive(db, deps(async () => false), {
      reportId: report.id, previewRunId: "prv-1", actor: OWNER,
    }),
    (err) => err.code === "sender_not_ready",
  );
  assert.equal((await getReport(db, report.id)).status, "draft", "nothing was written");

  // A ready sender that is the owner's own sealed choice still goes live.
  await approveGoLive(db, deps(async () => true), {
    reportId: report.id, previewRunId: "prv-1", actor: OWNER,
  });
  const live = await getReport(db, report.id);
  assert.equal(live.status, REPORT_LIVE);
  assert.equal(live.sender_account_id, ACCOUNT, "the email report keeps its sender");

  // ...and the same report with the account moved by a direct UPDATE (no seal over it) is refused again.
  await updateReportColumns(db, report.id, {
    status: "draft", live_seal: null, live_nonce: null, sender_account_id: "ma-8899aabbccddeeff",
  });
  await assert.rejects(
    () => approveGoLive(db, deps(async () => true), {
      reportId: report.id, previewRunId: "prv-1", actor: OWNER,
    }),
    (err) => err.code === "sender_not_ready",
    "an unsealed sender is not the owner's choice, whatever its readiness",
  );
});

test("approvedSenderAccount names no account for a dashboard live set that is not behind the sender seal", async () => {
  const db = await freshDb();
  const ACCOUNT = "ma-0011223344556677";
  // A dashboard row carrying a sender written straight into the column: no settings save, so no seal.
  const row = await savedReport(db, { delivery_mode: "dashboard", sender_account_id: ACCOUNT });
  const forged = await getReport(db, row.id);
  const dashboardLive = { senderAccountId: ACCOUNT, deliveryMode: "dashboard" };
  assert.equal(await approvedSenderAccount(db, approvalsDeps(), dashboardLive, forged), "",
    "a dashboard live set names no account it cannot prove");
  assert.equal(await approvedSenderAccount(db, approvalsDeps(), dashboardLive, null), "",
    "and none without a row to prove it from either");
  // A clean dashboard names no account at all.
  assert.equal(await approvedSenderAccount(db, approvalsDeps(),
    { senderAccountId: "", deliveryMode: "dashboard" }, forged), "");
  // Every other mode is unchanged: the verified live set's sealed sender is the account.
  assert.equal(await approvedSenderAccount(db, approvalsDeps(),
    { senderAccountId: ACCOUNT, deliveryMode: "email_link" }, null), ACCOUNT);
});

/* ------------------------------------- go-live, a dashboard the row was moved into */

test("a draft with a schedule flipped into dashboard mode in the row is refused at go-live", async () => {
  const db = await freshDb();
  // The row as a bot can write it: `delivery_mode` and `schedule_id` are plain columns in a bot-writable
  // database, so the mode can be flipped on a report that still has its schedule. Go-live is the check
  // that must not seal such a row: the settings switch is not the only door into the mode.
  const report = await savedReport(db, {
    delivery_mode: "email_link", schedule_id: await addScheduleRow(db),
  });
  await updateReportColumns(db, report.id, { delivery_mode: "dashboard" });
  const deps = approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: report.id, kind: "preview", status: "ok", recipeRev: report.rev }
      : null),
    senderReady: async () => true,
  });

  await assert.rejects(
    () => approveGoLive(db, deps, { reportId: report.id, previewRunId: "prv-1", actor: OWNER }),
    (err) => {
      assert.equal(err.code, "dashboard_has_schedule", "the same refusal the settings switch answers");
      return true;
    },
    "a dashboard is never scheduled, so a row that still has one was never approved to live",
  );
  const after = await getReport(db, report.id);
  assert.equal(after.status, "draft", "nothing was taken live");
  assert.equal(after.live_seal, null, "and no live seal was written over the schedule");

  // The other half of the same check: a recipient row written straight into the table (proposing one for a
  // dashboard is refused) blocks go-live with `dashboard_has_recipients` once the schedule is cleared.
  await clearReportSchedule(db, deps, { reportId: report.id, actor: OWNER });
  await db.execute({
    sql: `INSERT INTO report_recipients (id, report_id, address, state, proposed_by, created_at)
          VALUES ('rrc-00000000000000b1', ?, 'alex@example.com', 'approved', 'owner', ?)`,
    args: [report.id, T0],
  });
  await assert.rejects(
    () => approveGoLive(db, deps, { reportId: report.id, previewRunId: "prv-1", actor: OWNER }),
    (err) => {
      assert.equal(err.code, "dashboard_has_recipients");
      return true;
    },
  );
  const still = await getReport(db, report.id);
  assert.equal(still.status, "draft", "still nothing was taken live");
  assert.equal(still.live_seal, null, "and no seal was written over the recipient");
});

/* ------------------------------------------------------------------ a private project */

test("a private project's dashboard is allowed and gets no public token", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), SLUG, SLUG],
  });
  const file = setPrivateList([{ id: PROJECT, uuid: "a".repeat(32), slug: SLUG }]);
  assert.equal(file, reportsPrivatePath(process.env.CROW_HOME));
  try {
    const { id, artifactId } = await liveDashboard(db, rt);
    const row = await getReport(db, id);
    assert.equal(await reportIsPrivate(db, row), true, "the project really is on the owner's list");
    assert.equal(privateViolation(row, []), null, "a dashboard is one of the modes a private project allows");
    assert.equal(privateViolation({ ...row, delivery_mode: "email_full" }, []),
      "private_project_full_email", "a full email still is not");

    // No public token: the link generator refuses a private report before it mints anything, whatever the
    // mode, so there is no `/r/<token>` for a dashboard either.
    const link = await publicLinkFor(db, {
      report: row,
      recipient: { id: "rrc-00000000000000a2", address: "alex@example.com", commentTier: "c", state: "approved" },
      run: { id: "rrn-00000000000000a3" },
      sendId: "rsd-00000000000000a4",
      deps: { artifacts: rt, approvals: approvalsDeps(), now: () => T0 },
    });
    assert.equal(link, null, "a private report never gets a public link");
    const tokens = await rowsOf(db, "SELECT COUNT(*) AS n FROM report_link_tokens");
    assert.equal(Number(tokens[0].n), 0, "and no token row was written");
    assert.match(artifactId, /^art_/);
  } finally {
    clearPrivateList();
  }
  // The list is gone again: the same project is not private any more.
  assert.equal(await reportIsPrivate(db, { project_id: PROJECT, id: "rpt-0000000000000000" }), false);
});

/* --------------------------------------------------------------------- the spec cap */

/** A temp workspace with the CSV the 13-chart recipes read (50 rows, two columns). */
function chartWorkspace(rows = 50) {
  const dir = mkdtempSync(join(root, "ws-"));
  const lines = ["label,value"];
  for (let index = 0; index < rows; index += 1) lines.push(`row ${index + 1},${(index * 7) % 100}`);
  writeFileSync(join(dir, "items.csv"), `${lines.join("\n")}\n`);
  return dir;
}

/** One recipe: the CSV source and `count` chart blocks, each one `vega-lite` fence in the document. */
function chartRecipe(count) {
  const blocks = [{ id: "src", type: "workspace_file", settings: { path: "items.csv" } }];
  for (let index = 0; index < count; index += 1) {
    blocks.push({
      id: `c${index + 1}`,
      type: "chart",
      settings: {
        spec: {
          mark: "bar",
          encoding: {
            x: { field: "label", type: "nominal" },
            y: { field: "value", type: "quantitative" },
          },
        },
      },
    });
  }
  return { blocks };
}

test("a dashboard document may carry 40 charts and every other report keeps 12", () => {
  assert.equal(DOCUMENT_LIMITS.specsPerVersion, 12);
  assert.equal(DASHBOARD_SPECS_PER_VERSION, 40);
  assert.equal(bundleLimits.MAX_SPECS_PER_VERSION, DASHBOARD_SPECS_PER_VERSION,
    "the renderer's ceiling for a NAMED limit is the dashboard's own number, so the two doors cannot disagree");
  assert.equal(DOCUMENT_LIMITS.specsPerVersion, bundleLimits.LIMITS.specsPerVersion,
    "and the default stays the renderer's twelve");
  assert.deepEqual(documentLimitsFor({ delivery_mode: "dashboard" }), {
    documentMarkdownBytes: DOCUMENT_LIMITS.documentMarkdownBytes,
    specsPerVersion: 40,
    tooLargeText: TOO_LARGE_DASHBOARD_TEXT,
  });
  assert.deepEqual(documentLimitsFor({ deliveryMode: "dashboard" }), {
    documentMarkdownBytes: DOCUMENT_LIMITS.documentMarkdownBytes,
    specsPerVersion: 40,
    tooLargeText: TOO_LARGE_DASHBOARD_TEXT,
  }, "a live set also names the mode");
  assert.deepEqual(documentLimitsFor({ delivery_mode: "email_link" }), DOCUMENT_LIMITS);
  assert.equal(documentLimitsFor({ delivery_mode: "email_link" }).tooLargeText, undefined,
    "only a dashboard names a refusal sentence, and its sentence quotes its own forty");
  assert.deepEqual(documentLimitsFor(null), DOCUMENT_LIMITS);
});

test("a dashboard run with 13 charts succeeds, a normal report with 13 is refused, and a dashboard with 41 is refused", async () => {
  const db = await freshDb();
  const workspaceDir = chartWorkspace();
  const seam = { testSeams: true, workspaceDirFor: () => workspaceDir };

  const dashboard = await savedReport(db, { delivery_mode: "dashboard" });
  const thirteen = await runRecipe(db, seam, {
    report: await getReport(db, dashboard.id),
    recipe: chartRecipe(13),
    run: { id: "rrn-0000000000000010", trigger: "manual", startedAt: T0, createdAt: T0 },
    live: null,
    state: {},
  });
  assert.deepEqual(thirteen.sourceErrors, []);
  assert.equal(countSpecFences(thirteen.document.markdown), 13, "thirteen fences were written");
  assert.equal(thirteen.items.length, 50);

  // The same recipe on a report that is not a dashboard is refused exactly as before.
  const plain = await savedReport(db, { delivery_mode: "email_link", comment_tier_default: "c" });
  const plainRow = await getReport(db, plain.id);
  await assert.rejects(
    () => runRecipe(db, seam, {
      report: plainRow,
      recipe: chartRecipe(13),
      run: { id: "rrn-0000000000000011", trigger: "manual", startedAt: T0, createdAt: T0 },
      live: null,
      state: {},
    }),
    (err) => {
      assert.equal(err.code, "too_large");
      assert.equal(err.message, TOO_LARGE_TEXT);
      return true;
    },
    "a delivered report still has twelve",
  );

  // ...and a dashboard over its own cap is refused on the same path, in its own words: the report
  // sentence names twelve charts, so a dashboard carries the sentence that names its forty.
  const dashboardRow = await getReport(db, dashboard.id);
  await assert.rejects(
    () => runRecipe(db, seam, {
      report: dashboardRow,
      recipe: chartRecipe(41),
      run: { id: "rrn-0000000000000012", trigger: "manual", startedAt: T0, createdAt: T0 },
      live: null,
      state: {},
    }),
    (err) => {
      assert.equal(err.code, "too_large");
      assert.equal(err.message, TOO_LARGE_DASHBOARD_TEXT);
      assert.notEqual(err.message, TOO_LARGE_TEXT, "the report sentence is unchanged, and is not this one");
      return true;
    },
    "forty-one is over the dashboard's forty",
  );
});

/* ------------------------------------- the renderer's second door (a kit, and the chart cap) */

const RENDERED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

/** A kit shaped like `design.kit()`'s answer: `render` is what render.js's renderSpec calls, and
 *  `themes`/`resolve` are what libsFor reads when a source names libs (a report never does). Like the real
 *  kit it draws one picture per spec, and it counts the calls so a test can see every chart was drawn. */
function stubKit() {
  const calls = [];
  return {
    calls,
    themes: new Map(),
    resolve: () => ({ files: [], refs: [], entries: [] }),
    render: async (engine, source) => { calls.push([engine, source]); return RENDERED_SVG; },
  };
}

/** The runtime with the Design kit seam a run's write gets in production. The bridge itself loads the
 *  installed kit (`artifact-bridge.js` loadArtifactsRuntime), so the injected runtime is the only place a
 *  test can put one — which is also the reason a bot cannot. */
function kitRuntime(rt, kit) {
  return { ...rt, design: { kit: async () => kit } };
}

/** `count` chart fences, each one a DIFFERENT spec, so a full render really draws `count` pictures instead
 *  of reusing one render (render.js caches by the spec's own hash). */
function chartFences(count) {
  return Array.from({ length: count }, (_, index) => "```vega-lite\n" + JSON.stringify({
    description: `chart ${index + 1}`,
    mark: "bar",
    data: { values: [{ label: "a", value: index + 1 }] },
    encoding: { x: { field: "label", type: "nominal" }, y: { field: "value", type: "quantitative" } },
  }) + "\n```").join("\n\n");
}

/** The same recipe, with a different spec per chart (so every chart is a render of its own). */
function distinctChartRecipe(count) {
  const recipe = chartRecipe(count);
  recipe.blocks.slice(1).forEach((block, index) => {
    block.settings = { ...block.settings, spec: { ...block.settings.spec, description: `chart ${index + 1}` } };
  });
  return recipe;
}

/** The rendered SVG files one version carries, read from its own manifest. */
async function renderedSvgFiles(db, artifactId, n) {
  const row = await bundleStore.getVersion(db, artifactId, n);
  return JSON.parse(row.files_json).filter((file) => /^__render\/b\d+\.svg$/.test(String(file.path)));
}

test("with the Design kit, a dashboard run's 13 charts all render into the version it writes", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = kitRuntime(await runtime(db), kit);
  const { id, artifactId } = await liveDashboard(db, rt);
  const workspaceDir = chartWorkspace();
  const seam = { testSeams: true, workspaceDirFor: () => workspaceDir };
  const row = await getReport(db, id);
  const run = { id: "rrn-0000000000000030", trigger: "manual", startedAt: T0, createdAt: T0 };

  // The run's own check allows thirteen for a dashboard (DASHBOARD_SPECS_PER_VERSION), and the version it
  // writes must not refuse them again: the write names the same number to the renderer.
  const executed = await runRecipe(db, seam, {
    report: row, recipe: distinctChartRecipe(13), run, live: null, state: {},
  });
  assert.deepEqual(executed.sourceErrors, []);
  assert.equal(countSpecFences(executed.document.markdown), 13, "the run wrote thirteen chart fences");

  const before = await artifactVersionCount(db, artifactId);
  const n = await writeRunVersion(db, { artifacts: rt }, {
    report: row,
    run,
    source: executed.document,
    allowedLinks: executed.allowedLinks,
    live: { artifactId, deliveryMode: "dashboard" },
  });
  assert.equal(await artifactVersionCount(db, artifactId), before + 1, "one version, not a refusal");
  const svgs = await renderedSvgFiles(db, artifactId, n);
  assert.equal(svgs.length, 13, "thirteen rendered SVGs ride the version");
  assert.equal(kit.calls.length, 13, "every chart was drawn, none came from a cache");
  assert.match(String(await rt.blobs.get(svgs[0].key)), /^<svg/, "and they are the kit's own SVG");
});

test("with the Design kit, a normal report run with 13 charts is still refused at the version write", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = kitRuntime(await runtime(db), kit);
  const plain = await savedReport(db, { delivery_mode: "email_link", comment_tier_default: "c" });
  const row = await getReport(db, plain.id);
  const run = { id: "rrn-0000000000000031", trigger: "manual", startedAt: T0, createdAt: T0 };

  await assert.rejects(
    () => writeRunVersion(db, { artifacts: rt }, {
      report: row,
      run,
      source: { markdown: `# ${row.title}\n\n${chartFences(13)}`, title: row.title },
    }),
    (err) => {
      assert.equal(err.code, "too_many_specs");
      assert.equal(err.message, "at most 12 charts and diagrams per document");
      return true;
    },
    "the renderer's own twelve, exactly as before a dashboard existed",
  );
  assert.equal(kit.calls.length, 0, "refused before a single chart was drawn");
});

test("the artifacts MCP tool cannot pass the dashboard limit: thirteen charts are refused there too", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = await runtime(db);
  const tools = {};
  const FakeServer = class { tool(name, _desc, _schema, fn) { tools[name] = fn; } };
  const { createArtifactsMcpServer } = await import("../bundles/artifacts/server/mcp.js");
  const { z } = await import("zod");
  createArtifactsMcpServer({
    db,
    blobs: rt.blobs,
    McpServer: FakeServer,
    z,
    verifyActor: () => true,
    // The kit a bot's mount really gets, AND a limit smuggled into the render deps: the store builds its
    // render options from a fixed list (`renderOptions`), so nothing here reaches the renderer's cap.
    renderDeps: { markdownBlocks, design: { kit: async () => kit }, specsLimit: DASHBOARD_SPECS_PER_VERSION },
  });
  const extra = {
    authInfo: { clientId: "local-mcp" },
    requestInfo: {
      headers: {
        "x-crow-actor-kind": "bot",
        "x-crow-actor-id": "bobby",
        "x-crow-actor-thread": "perchlive-dashboard",
        "x-crow-actor-gateway": "perch",
        "x-crow-actor-sig": "f".repeat(64),
      },
    },
  };
  const res = await tools.artifact_create(
    { title: "Thirteen", type: "document", source: { markdown: chartFences(13) } }, extra,
  );
  assert.equal(res.isError, true, JSON.stringify(res));
  assert.match(res.content[0].text, /at most 12 charts and diagrams per document/);
  assert.equal(kit.calls.length, 0, "the smuggled limit never reached the renderer");
  assert.equal(await artifactCount(db), 0, "and no artifact was made");
});

test("with the Design kit, a dashboard's forty-first chart is refused at the version write", async () => {
  const db = await freshDb();
  const kit = stubKit();
  const rt = kitRuntime(await runtime(db), kit);
  const { id, artifactId } = await liveDashboard(db, rt);
  const row = await getReport(db, id);
  const run = { id: "rrn-0000000000000032", trigger: "manual", startedAt: T0, createdAt: T0 };
  const before = await artifactVersionCount(db, artifactId);

  await assert.rejects(
    () => writeRunVersion(db, { artifacts: rt }, {
      report: row,
      run,
      source: { markdown: `# ${row.title}\n\n${chartFences(41)}`, title: row.title },
      live: { artifactId, deliveryMode: "dashboard" },
    }),
    (err) => {
      assert.equal(err.code, "too_many_specs");
      assert.equal(err.message, "at most 40 charts and diagrams per document",
        "the dashboard's forty, not a number a caller names");
      return true;
    },
    "forty-one is over the dashboard's forty at the renderer too",
  );
  assert.equal(await artifactVersionCount(db, artifactId), before, "and nothing was written");
  assert.equal(kit.calls.length, 0);
});

/* ---------------------------------------------------------------- a manual dashboard run */

test("a manual run of a live dashboard writes one artifact version and no send or delivery rows", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  const { id, artifactId, deps } = await liveDashboard(db, rt);
  const before = await artifactVersionCount(db, artifactId);
  assert.equal(before, 1, "the artifact's seed version");

  const notes = [];
  const deliveries = [];
  const { runId } = await startRun(db, { now: () => T0 }, {
    reportId: id, trigger: "manual", requestedBy: "owner",
  });
  const out = await runWithExpected(db, {
    approvals: deps,
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => ({ items: [{ subject: "one" }, { subject: "two" }] }),
    writeVersion: makeWriteVersion({ artifacts: rt }),
    deliver: async (dbArg, payload) => {
      deliveries.push(payload);
      return deliver(dbArg, {
        approvals: deps, now: () => T0, getSecrets: () => [], notify: async (_db, note) => notes.push(note),
      }, payload);
    },
  }, runId);

  assert.equal(out.status, "ok");
  const row = await getRun(db, runId);
  assert.equal(row.status, "ok");
  assert.equal(await artifactVersionCount(db, artifactId), before + 1, "exactly one new version");
  const mapped = await rowsOf(db, "SELECT * FROM report_versions WHERE artifact_id = ? AND n = ?",
    [artifactId, out.artifactVersion]);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].run_id, runId);
  assert.equal(mapped[0].report_id, id);

  // The delivery path stopped where `crow_only` stops: no recipient work, no send row, no mail, no notice
  // for a run that finished `ok` with notify-every-run off.
  assert.equal(deliveries.length, 1, "the delivery seam was reached once");
  assert.equal(deliveries[0].status, "ok");
  assert.equal(deliveries[0].report.delivery_mode, "dashboard");
  assert.equal(await sendRowCount(db, id), 0, "no send-log row");
  assert.deepEqual(notes, [], "and the owner's bell says nothing about a finished dashboard run");

  // The real delivery answer for a dashboard is all zeros, whatever it was handed.
  const counts = await deliver(db, {
    approvals: deps, now: () => T0, getSecrets: () => [], notify: async (_db, note) => notes.push(note),
  }, { report: await getReport(db, id), run: row, live: null, status: "ok", artifactVersion: 2 });
  assert.deepEqual(counts, { sent: 0, refused: 0, failed: 0, unknown: 0, skipped: 0 });
  assert.deepEqual(notes, [], "still nothing to say");
});

/* ------------------------------------------------------------------------ the seal */

test("switching a LIVE dashboard's delivery mode breaks the seal, and the report stops running", async () => {
  const db = await freshDb();
  const rt = await runtime(db);
  const { id, artifactId, deps } = await liveDashboard(db, rt);
  assert.equal(await isLive(db, deps, await getReport(db, id)), true);

  // A plain column write, with no seal code involved: `deliveryMode` is in the live set, so this is what
  // breaks it (and the report is paused by the settings route; here the row is moved directly).
  await updateReportColumns(db, id, { delivery_mode: "email_link" });
  const moved = await getReport(db, id);
  assert.equal(moved.status, REPORT_LIVE, "the status word still says live");
  assert.equal(await isLive(db, deps, moved), false, "but its seal no longer covers the row");

  const { runId } = await startRun(db, { now: () => T0 }, {
    reportId: id, trigger: "manual", requestedBy: "owner",
  });
  const before = await artifactVersionCount(db, artifactId);
  const out = await runWithExpected(db, {
    approvals: deps,
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => ({ items: [{ subject: "one" }] }),
    writeVersion: makeWriteVersion({ artifacts: rt }),
    deliver: async () => {},
  }, runId);
  assert.equal(out.status, "failed");
  assert.equal(out.artifactVersion, null);
  assert.equal((await getRun(db, runId)).errorText, NOT_LIVE_TEXT);
  assert.equal(await artifactVersionCount(db, artifactId), before, "and no version was written");

  // The same holds the other way: a live report switched INTO dashboard mode stops too.
  const other = await freshDb();
  const plain = await savedReport(other, {
    delivery_mode: "email_link",
    comment_tier_default: "c",
    sender_account_id: "ma-0011223344556677",
    schedule_id: await addScheduleRow(other),
  });
  await updateSettings(other, approvalsDeps({ senderReady: async () => true }), {
    reportId: plain.id, settings: { sender_account_id: "ma-0011223344556677" }, actor: OWNER,
  });
  const plainDeps = approvalsDeps({
    senderReady: async () => true,
    getRun: async (_db, runId) => (runId === "prv-1"
      ? { id: "prv-1", reportId: plain.id, kind: "preview", status: "ok", recipeRev: plain.rev }
      : null),
  });
  await approveGoLive(other, plainDeps, { reportId: plain.id, previewRunId: "prv-1", actor: OWNER });
  assert.equal(await isLive(other, plainDeps, await getReport(other, plain.id)), true);
  await updateReportColumns(other, plain.id, { delivery_mode: "dashboard" });
  assert.equal(await isLive(other, plainDeps, await getReport(other, plain.id)), false);
});

