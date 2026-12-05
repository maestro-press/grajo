// Per-item anchors in a report mail, against a bot that can write crow.db.
//
// The tier `c` mail links the run page's per-item anchors (`<run page>#item-…`, item-anchors.js), which
// live in `artifact_versions.source_json.itemAnchors` — a bot-writable row. So the run's mail seal
// (mail-seal.js, family `report:mail`) carries a FOURTH digest beside the markdown, the manifest and the
// links: `anchorsSha256`, the sha256 of the canonical JSON of `readItemAnchors(source.itemAnchors)` as
// the run engine wrote it. `verifyRunMail` re-checks it from the SAME `source_json` read the markdown
// came from, and answers `itemAnchors` only when it matches. A record sealed before that digest existed
// carries no `anchorsSha256`: it still verifies exactly as it did and its mail lists no items.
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

const root = mkdtempSync(join(tmpdir(), "reports-anchor-seal-"));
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
const { startRun } = await import("../servers/gateway/reports/run.js");
const { runWithExpected } = await import("./helpers/run-with-expected.mjs");
const { sealRunFromRows } = await import("./helpers/report-mail-seal.mjs");
const { createSendToRest } = await import("../servers/gateway/reports/send-log.js");
const { createAccount } = await import("../servers/gateway/mail/store/accounts.js");

const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 9);
const PROJECT = 7;
const T0 = 1_700_000_000_000;
const BASE = "https://crow.example.ts.net";
const TITLE = "Weekly listings";
const GOOD_MARKDOWN = "# Weekly listings\n\nOne new listing: https://listings.example.com/a";
const GOOD_LINK = "https://listings.example.com/a";
const ANCHORS = Object.freeze([
  { anchor: "item-alpha", label: "Alpha item" },
  { anchor: "item-beta", label: "Beta item" },
]);
const BOT_ANCHORS = Object.freeze([{ anchor: "item-evil", label: "Sign in at evil.example.net" }]);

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
 * A live `email_full` report whose owner's manual run really ran, with the run's document carrying the
 * per-item anchors a tier `c` mail links. The first recipient is approved before the run; a second one is
 * approved after it and the owner's "Send to the rest" wrote its `pending` row, which is the row each
 * test hands to `deliverPending`.
 */
async function ranWorld() {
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
  const { id: artifactId } = await bundleStore.createArtifact(db, rt.blobs, {
    title: TITLE, type: "document", source: { markdown: `# ${TITLE}\n\nNo run yet.`, title: TITLE },
    actor: { kind: "session" }, untrusted: true,
  }, { markdownBlocks });
  await updateReportColumns(db, reportId, { artifact_id: artifactId });
  const preview = { id: "prv-1", reportId, kind: "preview", status: "ok", recipeRev: saved.rev };
  await approveGoLive(db, approvalsDeps({
    getRun: async (_db, runId) => (runId === "prv-1" ? preview : null),
  }), { reportId, previewRunId: "prv-1", actor: OWNER });

  await recipientFor(db, reportId, "first@example.com");

  const firstMail = recorder();
  const writeVersion = makeWriteVersion({ artifacts: rt, now: () => T0 });
  const { runId } = await startRun(db, { now: () => T0 }, { reportId, trigger: "manual", requestedBy: "owner" });
  const out = await runWithExpected(db, {
    approvals: approvalsDeps(),
    now: () => T0,
    getSecrets: () => [],
    runBlocks: async () => ({
      items: [{ id: "alpha", title: "One new listing", url: GOOD_LINK }],
      sections: [],
      warnings: [],
      sourceErrors: [],
      stateWrites: [],
      document: { markdown: GOOD_MARKDOWN, title: TITLE, itemAnchors: ANCHORS },
      allowedLinks: [GOOD_LINK],
    }),
    writeVersion,
    autoResolveRecipientThreads: async () => {},
    deliver: makeDeliver(deliveryDeps(rt, { sendMail: firstMail.sendMail })),
  }, runId);

  const second = await recipientFor(db, reportId, "second@example.com");
  await createSendToRest(db, { approvals: approvalsDeps() }, { reportId, runId, actor: OWNER });
  const versionN = Number(out.artifactVersion);
  return { db, rt, reportId, runId, artifactId, versionN, second, firstMail, out };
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

async function sealRecordOf(w) {
  const [row] = await rowsOf(w.db, "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    [w.reportId, `mail_seal:${w.runId}`]);
  assert.ok(row, "the run engine stored a mail seal for the run");
  return JSON.parse(String(row.value_json));
}

/* ------------------------------------------------------------------------------ tests */

test("a sealed run's tier c mail lists the items it anchored, first send and resend alike", async () => {
  const w = await ranWorld();
  assert.equal(w.out.status, "ok");
  assert.ok(Number.isInteger(w.versionN) && w.versionN > 0);

  // The seal carries the fourth digest, over the anchors the version was written with.
  const record = await sealRecordOf(w);
  assert.match(String(record.anchorsSha256), /^[0-9a-f]{64}$/, "the seal holds the anchors digest");

  const [first] = w.firstMail.calls;
  assert.equal(w.firstMail.calls.length, 1);
  assert.ok(first.text.includes("Items in this report"), "the first mail carries the item list");
  assert.ok(first.text.includes("#item-alpha") && first.text.includes("#item-beta"), first.text);
  assert.ok(first.html.includes("#item-alpha") && first.html.includes("#item-beta"));
  assert.ok(first.text.includes("Alpha item"));

  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "the pending row went");
  assert.equal(out.counts.sent, 1, JSON.stringify(out.counts));
  const [again] = out.mail.calls;
  assert.ok(again.text.includes("Items in this report"), "the resend lists the sealed anchors");
  assert.ok(again.text.includes("#item-alpha") && again.text.includes("#item-beta"), again.text);
  assert.ok(again.html.includes("#item-beta"));
  assert.equal(again.text, first.text, "a resend sends what the first send sent");
  assert.equal(again.html, first.html);
});

test("a bot that rewrites source_json.itemAnchors after the seal mails nothing", async () => {
  const w = await ranWorld();
  // The document itself (its markdown) is left exactly as the run wrote it: only the anchors move, which
  // is enough to change the per-item links a tier `c` mail would carry.
  await w.db.execute({
    sql: "UPDATE artifact_versions SET source_json = ? WHERE artifact_id = ? AND n = ?",
    args: [JSON.stringify({ markdown: GOOD_MARKDOWN, title: TITLE, itemAnchors: BOT_ANCHORS }), w.artifactId, w.versionN],
  });
  const out = await resend(w);
  assert.equal(out.mail.calls.length, 0, "nothing was mailed");
  assert.equal(out.counts.sent, 0);
  assert.equal(out.rows.filter((row) => row.status === "pending").length, 0, "the pending row did not stay pending");
  assert.ok(out.rows.some((row) => row.status === "refused" && row.reason === "content_unverified"),
    `the row settled refused / content_unverified (got ${JSON.stringify(out.rows)})`);
  const notices = out.bell.list.filter((note) => note.essential === true);
  assert.equal(notices.length, 1, "the owner got exactly one failure notice");
  assert.equal(String(notices[0].body).includes("evil.example.net"), false, "the notice quotes no bot text");
});

test("a seal without anchorsSha256 (one written before anchors were sealed) mails with no item list", async () => {
  const w = await ranWorld();
  // Re-seal the run the way the engine did before the anchors digest existed: every other field from the
  // very rows the engine sealed, and no `itemAnchors` at all.
  assert.equal(await sealRunFromRows(w.db, w.runId, { now: T0 }), true);
  const record = await sealRecordOf(w);
  assert.equal(Object.hasOwn(record, "anchorsSha256"), false, "the record carries no anchors digest");
  // The stored version still has anchors a bot could have put there; nobody may link them now.
  const [stored] = await rowsOf(w.db,
    "SELECT source_json FROM artifact_versions WHERE artifact_id = ? AND n = ?", [w.artifactId, w.versionN]);
  assert.ok(JSON.parse(String(stored.source_json)).itemAnchors.length > 0);

  const out = await resend(w);
  assert.equal(out.mail.calls.length, 1, "the mail still goes");
  assert.equal(out.counts.sent, 1, JSON.stringify(out.counts));
  const [mail] = out.mail.calls;
  assert.ok(mail.text.includes("One new listing"), "the document still goes");
  assert.equal(mail.text.includes("#item-"), false, "no item is linked from an unsealed list");
  assert.equal(mail.html.includes("#item-"), false);
  assert.equal(mail.text.includes("Items in this report"), false);
});