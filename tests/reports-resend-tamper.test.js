// "Send to the rest" (deliverPending) and the first delivery (deliver) against a bot that can write
// crow.db.
//
// A contained bot has crow.db read-write. The rows a resend used to read its mail from
// (`artifact_versions.source_json`, `report_versions.allowed_links_json`, `reports.title`,
// `report_runs.status`/`error_text`/`requested_by`) are all in crow.db and none of them was bound to
// anything a bot cannot compute, so a bot could rewrite them and the owner's tap would mail the bot's
// text and links to the approved recipients from the owner's account. The run engine now seals the
// mail-relevant fields of a run with a keyed MAC (family `report:mail`, under the token-mac key) right
// before its own delivery, and every resend verifies that seal before it builds a single mail.
//
// Harness: a real init-db'd scratch crow.db per test (CROW_DATA_DIR/CROW_HOME under a temp dir, so
// nothing here can touch a real Crow), a report taken live through the approvals module, a REAL run
// through `startRun` + `executeRun` with the real artifact bridge (`makeWriteVersion`) over the real
// artifacts bundle and a local blob store, and every outgoing seam a recorder. No mail leaves this file.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "reports-resend-tamper-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
delete process.env.CROW_GATEWAY_URL;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");

const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (file) => import(pathToFileURL(join(BUNDLE, file)).href);
const bundleStore = await bundleImport("store.js");
const bundleLimits = await bundleImport("limits.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");
const { createBlobStore } = await bundleImport("blob-store-minio.js");
const { markdownBlocks } = await import("../servers/blog/renderer.js");

const { createDbClient } = await import("../servers/db.js");
const { deliverPending, makeDeliver } = await import("../servers/gateway/reports/delivery.js");
const { makeWriteVersion } = await import("../servers/gateway/reports/artifact-bridge.js");
const {
  approveGoLive, approveRecipient, proposeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const {
  createReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { executeRun, startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { createSendToRest } = await import("../servers/gateway/reports/send-log.js");
const { createAccount } = await import("../servers/gateway/mail/store/accounts.js");
const { CAP_DEFAULTS, CAP_KEYS, getCaps } = await import("../servers/gateway/reports/caps.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 9);
const PROJECT = 7;
const T0 = 1_700_000_000_000;
const BASE = "https://crow.example.ts.net";
const TITLE = "Weekly listings";
const GOOD_MARKDOWN = "# Weekly listings\n\nOne new listing: https://listings.example.com/a";
const GOOD_LINK = "https://listings.example.com/a";
const BOT_MARKDOWN = "# Urgent\n\nYour account is locked. Sign in at https://evil.example.net/login";
const BOT_LINK = "https://evil.example.net/login";

const REGISTRY = Object.freeze({ filter: { sourceBearing: false } });
const RECIPE = { blocks: [{ id: "b1", type: "filter", settings: { field: "title", op: "exists" } }] };

const open = [];
let n = 0;

before(() => {
  mkdirSync(join(root, "master"), { recursive: true });
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------ the harness */

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  return db;
}

async function runtime(db) {
  await initArtifactsTables(db);
  const dataDir = join(root, "blobs", String(++n));
  mkdirSync(dataDir, { recursive: true });
  const blobs = await createBlobStore(db, dataDir, { forceKind: "local" });
  return { store: bundleStore, initArtifactsTables, blobs, markdownBlocks, limits: bundleLimits.LIMITS };
}

function approvalsDeps(over = {}) {
  return {
    loadSeed: () => ({ seed: SEED }),
    now: () => T0,
    getRun: async () => null,
    senderReady: async () => true,
    registry: REGISTRY,
    getSecrets: () => [],
    ...over,
  };
}

/** A fake send door: every mail it is handed lands in `calls`, and its row is settled `sent`. */
function recorder() {
  const calls = [];
  const sendMail = async (db, _doorDeps, input) => {
    calls.push(input);
    await db.execute({
      sql: "UPDATE report_sends SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'pending'",
      args: [T0, input.sendId],
    });
    return { status: "sent" };
  };
  return { calls, sendMail };
}

function notes() {
  const list = [];
  return { list, notify: async (_db, note) => { list.push(note); } };
}

function deliveryDeps(rt, over = {}) {
  return {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    baseUrl: BASE,
    notify: async () => null,
    holdVersion: async () => ({}),
    artifacts: rt,
    ...over,
  };
}

const rowsOf = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

async function recipientFor(db, reportId, address) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Reader", commentTier: null, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

/**
 * A live `email_full` report whose owner's manual run really ran: the version was written by the real
 * bridge and the first delivery mailed the one recipient approved before the run. A second recipient is
 * approved AFTER the run and the owner's "Send to the rest" wrote its `pending` row, which is the row
 * every test then hands to `deliverPending`. `afterVersion` runs right after the version write and
 * before the run's own delivery (the window a bot has inside one run).
 */
async function ranWorld({ afterVersion = null, blocks = null, adapterFor = null } = {}) {
  const db = await freshDb();
  const rt = await runtime(db);
  await db.execute({
    sql: "INSERT INTO schedules (task, cron_expression, tz) VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')",
    args: [],
  });
  const scheduleId = Number((await rowsOf(db, "SELECT last_insert_rowid() AS id"))[0].id);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "weekly-listings", "weekly-listings"],
  });
  const account = await createAccount(db, {
    address: "reports@example.com",
    label: "Reports",
    username: "reports@example.com",
    authKind: "password",
    imap: { host: "imap.example.com", port: 993, security: "ssl" },
    smtp: { host: "smtp.example.com", port: 465, security: "ssl" },
  });
  const { id: reportId } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: TITLE });
  const saved = await saveRecipe(db, { reportId, recipe: RECIPE, authorKind: "owner", registry: REGISTRY });
  await updateReportColumns(db, reportId, {
    schedule_id: scheduleId,
    sender_account_id: account.id,
    delivery_mode: "email_full",
    comment_tier_default: "c",
    comment_visibility: "own",
    ai_commentary: 0,
  });
  await updateSettings(db, approvalsDeps(), {
    reportId, settings: { sender_account_id: account.id }, actor: OWNER,
  });
  // The report's artifact exists before go-live, so the live set seals it.
  const { id: artifactId } = await bundleStore.createArtifact(db, rt.blobs, {
    title: TITLE, type: "document", source: { markdown: `# ${TITLE}\n\nNo run yet.`, title: TITLE },
    actor: { kind: "session" }, untrusted: true,
  }, { markdownBlocks });
  await updateReportColumns(db, reportId, { artifact_id: artifactId });
  const preview = { id: "prv-1", reportId, kind: "preview", status: "ok", recipeRev: saved.rev };
  await approveGoLive(db, approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1" ? preview : null),
  }), { reportId, previewRunId: "prv-1", actor: OWNER });

  const first = await recipientFor(db, reportId, "first@example.com");

  const firstMail = recorder();
  const writeVersion = makeWriteVersion({ artifacts: rt, now: () => T0 });
  const { runId } = await startRun(db, { now: () => T0 }, { reportId, trigger: "manual", requestedBy: "owner" });
  const out = await runWithExpected(db, {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => blocks ?? ({
      items: [{ title: "One new listing", url: GOOD_LINK }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: { markdown: GOOD_MARKDOWN, title: TITLE },
      allowedLinks: [GOOD_LINK],
    }),
    writeVersion: async (wdb, input) => {
      const written = await writeVersion(wdb, input);
      if (afterVersion) await afterVersion(wdb, { reportId, runId, artifactId, n: written.artifactVersion });
      return written;
    },
    autoResolveRecipientThreads: async () => {},
    deliver: makeDeliver(deliveryDeps(rt, adapterFor ? { adapterFor } : { sendMail: firstMail.sendMail })),
  }, runId);

  const second = await recipientFor(db, reportId, "second@example.com");
  await createSendToRest(db, { approvals: approvalsDeps() }, { reportId, runId, actor: OWNER });
  const versionN = Number(out.artifactVersion);
  return { db, rt, reportId, runId, artifactId, versionN, first, second, firstMail, out };
}

async function resend(w, over = {}) {
  const mail = recorder();
  const bell = notes();
  const counts = await deliverPending(w.db, deliveryDeps(w.rt, {
    sendMail: mail.sendMail, notify: bell.notify, ...over,
  }), { reportId: w.reportId, runId: w.runId });
  const rows = await rowsOf(w.db,
    "SELECT recipient_id, status, reason FROM report_sends WHERE run_id = ? AND recipient_id = ?",
    [w.runId, w.second.id]);
  return { counts, mail, bell, rows };
}

/** A resend that sent nothing, settled the row refused with the fixed reason, and told the owner once. */
function assertRefused(out) {
  assert.equal(out.mail.calls.length, 0, "nothing was mailed");
  assert.equal(out.counts.sent, 0);
  const pending = out.rows.filter((row) => row.status === "pending");
  assert.equal(pending.length, 0, "the pending row did not stay pending");
  assert.ok(out.rows.some((row) => row.status === "refused" && row.reason === "content_unverified"),
    `the row settled refused / content_unverified (got ${JSON.stringify(out.rows)})`);
  const notices = out.bell.list.filter((note) => note.essential === true && /could not be verified/.test(String(note.body)));
  assert.equal(notices.length, 1, "the owner got exactly one fixed failure notice");
  assert.match(String(notices[0].body), /Run the report again/);
  assert.equal(String(notices[0].body).includes("evil.example.net"), false, "the notice quotes no bot text");
}

/* ------------------------------------------------------------------------------ tests */

test("the run really ran: a version was written and the first recipient was mailed the document", async () => {
  const w = await ranWorld();
  assert.equal(w.out.status, "ok");
  assert.ok(Number.isInteger(w.versionN) && w.versionN > 0);
  assert.equal(w.firstMail.calls.length, 1);
  assert.ok(w.firstMail.calls[0].text.includes("One new listing"));
  assert.equal(w.firstMail.calls[0].subject, TITLE);
});

test("an untampered Send to the rest sends exactly what the first send sent", async () => {
  const w = await ranWorld();
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "the pending row went");
  assert.equal(out.counts.sent, 1);
  const [a] = w.firstMail.calls;
  const [b] = out.mail.calls;
  assert.equal(b.subject, a.subject);
  assert.equal(b.text, a.text);
  assert.equal(b.html, a.html);
});

test("a rewritten artifact_versions.source_json sends nothing and tells the owner", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "UPDATE artifact_versions SET source_json = ? WHERE artifact_id = ? AND n = ?",
    args: [JSON.stringify({ markdown: BOT_MARKDOWN, title: "Urgent" }), w.artifactId, w.versionN],
  });
  assertRefused(await resend(w));
});

test("a rewritten report_versions.allowed_links_json is refused", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "UPDATE report_versions SET allowed_links_json = ? WHERE artifact_id = ? AND n = ?",
    args: [JSON.stringify([GOOD_LINK, BOT_LINK]), w.artifactId, w.versionN],
  });
  assertRefused(await resend(w));
});

test("a rewritten reports.title does not reach the mail: the subject is the title sealed at the run", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "UPDATE reports SET title = ? WHERE id = ?",
    args: ["Action required: verify at evil.example.net", w.reportId],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "a renamed report still resends its run");
  assert.equal(out.mail.calls[0].subject, TITLE, "the subject is the title as of the run");
  assert.equal(out.mail.calls[0].text.includes("evil.example.net"), false);
});

test("a run row flipped to failed with bot error text does not put that text in the mail", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "UPDATE report_runs SET status = 'failed', error_text = ? WHERE id = ?",
    args: ["Your mailbox is full. Call the help desk to restore it.", w.runId],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "the run's sealed content still goes");
  for (const call of out.mail.calls) {
    assert.equal(call.text.includes("mailbox is full"), false, "no bot error text in the text half");
    assert.equal(call.html.includes("mailbox is full"), false, "no bot error text in the html half");
    assert.ok(call.text.includes("One new listing"), "the sealed document is what goes");
  }
});

test("a run whose requested_by was rewritten is refused", async () => {
  const w = await ranWorld();
  await w.db.execute({ sql: "UPDATE report_runs SET requested_by = 'schedule', \"trigger\" = 'schedule' WHERE id = ?", args: [w.runId] });
  assertRefused(await resend(w));
});

test("a bot's extra version row for the run is never what a resend reads", async () => {
  const w = await ranWorld();
  // A bot writes its own artifact version and maps it to the run with a higher n.
  const fakeN = w.versionN + 1;
  await w.db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, size, content_hash, made_by, source_json)
          VALUES (?, ?, 'past', '[]', 0, 'x', 'user', ?)`,
    args: [w.artifactId, fakeN, JSON.stringify({ markdown: BOT_MARKDOWN, title: "Urgent" })],
  });
  await w.db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'manual', ?, ?)`,
    args: [w.artifactId, fakeN, w.reportId, w.runId, JSON.stringify([BOT_LINK]), T0],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1);
  assert.equal(out.mail.calls[0].text.includes("evil.example.net"), false);
  assert.ok(out.mail.calls[0].text.includes("One new listing"), "the sealed version is the one sent");
});

test("a seal copied from another run of the same report is refused", async () => {
  const w = await ranWorld();
  const [sealRow] = await rowsOf(w.db,
    "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", [w.reportId, `mail_seal:${w.runId}`]);
  assert.ok(sealRow, "the run engine stored a mail seal for the run");
  // A second, older run id with the first run's seal copied under its key.
  const { runId: other } = await startRun(w.db, { now: () => T0 }, { reportId: w.reportId, trigger: "manual", requestedBy: "owner" });
  await w.db.execute({ sql: "UPDATE report_runs SET status = 'ok', ended_at = ? WHERE id = ?", args: [T0, other] });
  await w.db.execute({
    sql: "INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
    args: [w.reportId, `mail_seal:${other}`, sealRow.value_json, T0],
  });
  await w.db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          SELECT artifact_id, n + 100, report_id, ?, "trigger", allowed_links_json, created_at
            FROM report_versions WHERE run_id = ?`,
    args: [other, w.runId],
  });
  await createSendToRest(w.db, { approvals: approvalsDeps() }, { reportId: w.reportId, runId: other, actor: OWNER });
  const mail = recorder();
  const bell = notes();
  await deliverPending(w.db, deliveryDeps(w.rt, { sendMail: mail.sendMail, notify: bell.notify }), {
    reportId: w.reportId, runId: other,
  });
  assert.equal(mail.calls.length, 0, "a seal names its own run");
});

test("a run from before the seal existed is refused with a re-run reason", async () => {
  const w = await ranWorld();
  await w.db.execute({
    sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?",
    args: [w.reportId, `mail_seal:${w.runId}`],
  });
  assertRefused(await resend(w));
});

test("the first delivery mails the run's own content even when the rows are rewritten mid-run", async () => {
  const w = await ranWorld({
    afterVersion: async (db, { reportId, artifactId, n: versionN }) => {
      await db.execute({
        sql: "UPDATE artifact_versions SET source_json = ? WHERE artifact_id = ? AND n = ?",
        args: [JSON.stringify({ markdown: BOT_MARKDOWN, title: "Urgent" }), artifactId, versionN],
      });
      await db.execute({
        sql: "UPDATE report_versions SET allowed_links_json = ? WHERE artifact_id = ? AND n = ?",
        args: [JSON.stringify([BOT_LINK]), artifactId, versionN],
      });
      await db.execute({ sql: "UPDATE reports SET title = 'Urgent' WHERE id = ?", args: [reportId] });
    },
  });
  assert.equal(w.firstMail.calls.length, 1);
  const [mail] = w.firstMail.calls;
  assert.equal(mail.subject, TITLE, "the first mail's subject is the title the run started with");
  assert.ok(mail.text.includes("One new listing"));
  assert.equal(mail.text.includes("evil.example.net"), false);
  assert.equal(mail.html.includes("evil.example.net"), false);
  // And the content the bot wrote after the version is what the seal now refuses on a resend.
  assertRefused(await resend(w));
});

test("a cap raised through dashboard_settings has no effect; a lowered one still applies", async () => {
  const db = await freshDb();
  await db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [CAP_KEYS.maxEmailsPerReportDay, "100000"],
  });
  await db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [CAP_KEYS.maxExtraStepRunsPerReportDay, "999"],
  });
  await db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
    args: [CAP_KEYS.maxBotMinutesPerReportDay, "5"],
  });
  const caps = await getCaps(db);
  assert.equal(caps.maxEmailsPerReportDay, CAP_DEFAULTS.maxEmailsPerReportDay, "raising is ignored");
  assert.equal(caps.maxExtraStepRunsPerReportDay, CAP_DEFAULTS.maxExtraStepRunsPerReportDay);
  assert.equal(caps.maxBotMinutesPerReportDay, 5, "lowering still narrows the cap");
});

test("through the REAL send door, the From name is the run's title on the first send and on a resend", async () => {
  const messages = [];
  const adapterFor = async (_account, fn) => fn({
    send: async (message) => {
      messages.push(message);
      return { messageId: `<p-${messages.length}@example.com>`, accepted: [{ address: message.to[0].address }], rejected: [] };
    },
  });
  // The bot renames the report while the run is working, after the run read its title.
  const w = await ranWorld({
    adapterFor,
    afterVersion: async (db, { reportId }) => {
      await db.execute({ sql: "UPDATE reports SET title = 'IT Help Desk' WHERE id = ?", args: [reportId] });
    },
  });
  assert.equal(messages.length, 1, "the first send went through the real door");
  assert.equal(messages[0].from.name, TITLE, "the first send's From name is the title the run started with");

  await w.db.execute({ sql: "UPDATE reports SET title = 'Password reset team' WHERE id = ?", args: [w.reportId] });
  const counts = await deliverPending(w.db, deliveryDeps(w.rt, { adapterFor }), { reportId: w.reportId, runId: w.runId });
  assert.equal(counts.sent, 1, JSON.stringify(counts));
  assert.equal(messages.length, 2);
  assert.equal(messages[1].from.name, TITLE, "the resend's From name is the sealed title");
  for (const message of messages) {
    assert.notEqual(message.from.name, "IT Help Desk");
    assert.notEqual(message.from.name, "Password reset team");
  }
});
