// The public report page refuses a run whose SEALED trigger is `preview`, whatever the bot-writable
// `report_runs.trigger` column says now.
//
// DEFENCE IN DEPTH AFTER #372. A preview run's mail seal now NAMES the version it wrote (artifactId, n,
// and the digests of that version's document, manifest and allowed links), so the seal-only read a public
// link's resolve makes — `verifyRunMail(..., { matchRun: false })`, whose question is only WHICH version —
// can verify for a preview record. Nothing on that path may then look at `report_runs.trigger` for the
// answer: that column is in crow.db, which a contained bot has read-write, so a bot that flips a preview
// run's row to `manual` must not turn the preview's sealed version into a page any recipient token opens.
// The resolve refuses on the SEALED trigger, and the comment route (which shares the same resolve) with it.
//
// Harness: a real init-db'd scratch crow.db (copied per test) with the artifacts bundle's own tables added
// by its own `initArtifactsTables` (a version hold is a bundle row), a real approved recipient through the
// approvals module, a real LIVE report sealed over its own live set, and the run, version, send and token
// rows written by hand so a test says exactly which version a token is bound to. The preview's seal is the
// one the run engine would have written (#372), made with the real sealer from the rows the test wrote —
// while the run row still says `preview` — and the token's whole binding is signed with the real MAC helper
// (`sealLinkBinding`), so nothing here fails for a reason other than the rule under test. Nothing sends
// anything and nothing starts a server.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "reports-link-sealed-preview-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);
const bundleStore = await bundleImport("store.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");

const { createDbClient } = await import("../servers/db.js");
const {
  hashToken, mintLinkToken, resolveLinkToken,
} = await import("../servers/gateway/reports/links.js");
const {
  approveRecipient, listRecipients, liveSetFor, proposeRecipient,
} = await import("../servers/gateway/reports/approvals.js");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { approvalSeal, formNonceFor, newApprovalNonce } = await import(
  "../servers/gateway/reports/seal.js");
const { mintReportLinkHash } = await import("../servers/gateway/reports/link-token.js");
const { sealLinkBinding, verifyRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { createDoorHandler } = await import("../servers/gateway/reports/public-door.js");
const { copyFor } = await import("../servers/gateway/reports/recipient-copy.js");
const { sealRunFromRows } = await import("./helpers/report-mail-seal.mjs");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;
const DAY_MS = 86_400_000;
const ARTIFACT = "art-report-1";
const PREVIEW_RUN = "rrn-00000000000000p1";
const PREVIEW_SEND = "rsd-00000000000000p1";
const MANUAL_RUN = "rrn-00000000000000m1";
const MANUAL_SEND = "rsd-00000000000000m1";
const TOKEN_ID = "rlt-preview0000000001";

const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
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

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  // The artifacts tables are bundle-owned, so init-db does not make them: a version hold needs them.
  await initArtifactsTables(db);
  return db;
}

/** The approvals seam: a fixed seed and clock, and no secret values to scrub. */
function approvalsDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [], ...over };
}

/** The link seam: the real artifacts store (holds), the real approval seed, and a fixed clock. */
function linksDeps(over = {}) {
  return { artifacts: { store: bundleStore }, approvals: approvalsDeps(), now: () => T0, ...over };
}

/** The door's seam: the same seed and clock (the door bridges one object into both modules). */
function doorDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, ...over };
}

async function addProject(db) {
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "weekly-listings", "weekly-listings"],
  });
}

/** One schedule row, which a live report's seal covers (`getSchedule` has to resolve it). */
async function addSchedule(db) {
  await db.execute({
    sql: `INSERT INTO schedules (task, cron_expression, tz)
          VALUES ('weekly-report', '0 7 * * 1', 'Europe/Berlin')`,
    args: [],
  });
  const { rows } = await db.execute({ sql: "SELECT last_insert_rowid() AS id", args: [] });
  return Number(rows[0].id);
}

/**
 * Seal one report live over the values its row holds now: the write `approveGoLive` makes, minus the
 * preview run and the sender a go-live insists on. A token only opens a report that is live over a seal
 * that still verifies, so a test's world has to carry a real seal.
 */
async function goLive(db, row) {
  const saved = await saveRecipe(db, { reportId: row.id, recipe: { blocks: [] }, authorKind: "owner" });
  const fresh = await getReport(db, row.id);
  const nonce = newApprovalNonce();
  const fields = await liveSetFor(db, approvalsDeps(), fresh, { rev: saved.rev, nonce });
  await updateReportColumns(db, row.id, {
    status: "live",
    live_rev: saved.rev,
    live_nonce: nonce,
    live_seal: approvalSeal("live", fields, SEED),
  });
  return getReport(db, row.id);
}

/** A real approved recipient: `listRecipients` reports it `verified`, so a token can open it. */
async function approvedRecipient(db, reportId, { address = "alex@example.com", tier = "a" } = {}) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Alex", commentTier: tier, proposedBy: "owner",
  });
  const approved = await approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
  const listed = (await listRecipients(db, reportId, approvalsDeps()))
    .find((candidate) => String(candidate.id) === String(approved.id));
  assert.ok(listed && listed.verified === true, "the recipient verifies, so a token may bind to it");
  return approved;
}

/** One LIVE report with one approved recipient (tier `a`: a comment-scope link). */
async function liveWorld() {
  const db = await freshDb();
  await addProject(db);
  const scheduleId = await addSchedule(db);
  const { id } = await createReport(db, {
    projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings",
  });
  await updateReportColumns(db, id, { schedule_id: scheduleId });
  const report = await goLive(db, await getReport(db, id));
  const recipient = await approvedRecipient(db, report.id);
  return { db, report, recipient };
}

async function addRun(db, { id, reportId, trigger }) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at)
          VALUES (?, ?, ?, 'owner', 'ok', ?)`,
    args: [id, reportId, trigger, T0],
  });
}

/**
 * The artifact, its version and the run-to-version map row, which is what a token pins. `trigger` is the
 * MAP row's own word: `report_versions.trigger` is bot-writable too, so a test says exactly which word the
 * seal check sees.
 */
async function addVersion(db, { n: versionN, reportId, runId, trigger }) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [ARTIFACT, versionN],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, ?, '[]', ?)`,
    args: [ARTIFACT, versionN, reportId, runId, trigger, T0],
  });
}

async function addSend(db, { id, runId, reportId, recipientId, status = "sent" }) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [id, runId, reportId, recipientId, status, T0, T0],
  });
}

/**
 * Write one link token row BY HAND and sign its whole binding with the real MAC helper (`sealLinkBinding`),
 * the way a mint does — but for a run and a version no mint could be made for. A token row and its binding
 * are both crow.db rows, so this is what a bot with write access could plant; the resolve must still refuse
 * it on the rule under test rather than on a broken binding.
 */
async function forgedToken(db, {
  id = TOKEN_ID, reportId, runId, sendId, recipientId, versionN, scope = "comment",
} = {}) {
  const raw = randomBytes(32).toString("base64url");
  const { rows } = await db.execute({
    sql: "SELECT approval_nonce FROM report_recipients WHERE id = ?",
    args: [recipientId],
  });
  const approvalNonce = String(rows[0]?.approval_nonce ?? "");
  assert.ok(approvalNonce, "the recipient row carries the nonce a binding names");
  const tokenHash = await mintReportLinkHash(db, raw);
  await db.execute({
    sql: `INSERT INTO report_link_tokens
            (id, report_id, recipient_id, run_id, send_id, artifact_id, version_n, token_hash, scope,
             approval_nonce, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [id, reportId, recipientId, runId, sendId, ARTIFACT, versionN, tokenHash, scope,
      approvalNonce, T0, T0 + DAY_MS],
  });
  await sealLinkBinding(db, {
    tokenId: id, reportId, recipientId, runId, sendId, artifactId: ARTIFACT, versionN, scope, approvalNonce,
  }, { now: T0 });
  return { tokenId: id, token: raw, approvalNonce };
}

async function artifactCommentCount(db) {
  const { rows } = await db.execute({ sql: "SELECT COUNT(*) AS n FROM artifact_comments", args: [] });
  return Number(rows[0].n);
}

/**
 * The world the rule exists for: a PREVIEW run whose mail seal names the version it wrote (#372), its
 * bot-writable `report_runs.trigger` then flipped to `manual`, its map row saying `manual` too, and a token
 * row bound to exactly that run and version with a binding that really verifies.
 *
 * The seal is written while the run row still says `preview` — that is what the engine would have sealed —
 * so the RECORD says preview even though every row around it now claims a sendable run.
 */
async function previewWorld({ versionN = 1 } = {}) {
  const w = await liveWorld();
  const { db, report, recipient } = w;
  await addRun(db, { id: PREVIEW_RUN, reportId: report.id, trigger: "preview" });
  await addVersion(db, { n: versionN, reportId: report.id, runId: PREVIEW_RUN, trigger: "manual" });
  assert.equal(await sealRunFromRows(db, PREVIEW_RUN, { now: T0 }), true,
    "the preview's own seal is written (#372: it names the version it wrote)");
  await addSend(db, {
    id: PREVIEW_SEND, runId: PREVIEW_RUN, reportId: report.id, recipientId: recipient.id,
  });
  // The bot's edit: the run row now claims a run that may be mailed.
  await db.execute({
    sql: `UPDATE report_runs SET "trigger" = 'manual' WHERE id = ?`,
    args: [PREVIEW_RUN],
  });
  const minted = await forgedToken(db, {
    reportId: report.id,
    runId: PREVIEW_RUN,
    sendId: PREVIEW_SEND,
    recipientId: recipient.id,
    versionN,
  });
  return { ...w, ...minted };
}

/** A real manual run of the same report, sealed the way the engine seals it, with its own live token. */
async function manualWorld({ versionN = 1 } = {}) {
  const w = await liveWorld();
  const { db, report, recipient } = w;
  await addRun(db, { id: MANUAL_RUN, reportId: report.id, trigger: "manual" });
  await addVersion(db, { n: versionN, reportId: report.id, runId: MANUAL_RUN, trigger: "manual" });
  assert.equal(await sealRunFromRows(db, MANUAL_RUN, { now: T0 }), true, "the run is sealed");
  await addSend(db, {
    id: MANUAL_SEND, runId: MANUAL_RUN, reportId: report.id, recipientId: recipient.id,
  });
  const minted = await mintLinkToken(db, linksDeps(), {
    report: await getReport(db, report.id),
    recipient,
    run: { id: MANUAL_RUN },
    sendId: MANUAL_SEND,
  });
  assert.ok(minted, "a real manual run still mints a link token");
  return { ...w, ...minted };
}

/* ------------------------------------------------- the sealed trigger, not the row's */

test("the seal still verifies with matchRun:false while its SEALED trigger says preview", async () => {
  const w = await previewWorld();
  // The whole point of the defence: the seal layer itself is satisfied here, so a resolve that looked only
  // at `report_runs.trigger` would open a preview's sealed version.
  const sealed = await verifyRunMail(w.db, {
    reportId: w.report.id, runId: PREVIEW_RUN, matchRun: false,
  });
  assert.equal(sealed.ok, true, "the seal-only read verifies");
  assert.equal(sealed.trigger, "preview", "and it still says the run was a preview");
  assert.equal(sealed.artifactId, ARTIFACT, "it names the version the preview wrote");
  assert.equal(sealed.pinned, 1);

  const { rows } = await w.db.execute({
    sql: `SELECT "trigger" FROM report_runs WHERE id = ?`, args: [PREVIEW_RUN],
  });
  assert.equal(rows[0].trigger, "manual", "and the bot-writable run row says a sendable word now");
});

test("resolve answers the normal unknown for a preview-sealed run whose row was flipped to manual", async () => {
  const w = await previewWorld();
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), w.token), { status: "unknown" },
    "a preview record never opens a page, whatever the run row says");
});

test("the comment POST on that token is the fixed unknown page and writes nothing", async () => {
  const w = await previewWorld();
  const handle = createDoorHandler(w.db, doorDeps());
  const view = await handle({ op: "view", token: w.token });
  assert.equal(view.status, 404, "the view is the listener's normal 404");
  assert.ok(view.html.includes(copyFor("en").unknownLink), "the fixed unknown line");

  const posted = await handle({
    op: "comment",
    token: w.token,
    text: "Please add the corner shop.",
    formNonce: formNonceFor(hashToken(w.token), SEED, T0),
  });
  assert.equal(posted.status, 404, "and so is a post to it, whatever nonce it carries");
  assert.ok(posted.html.includes(copyFor("en").unknownLink), "the same fixed unknown page");
  assert.equal(posted.ok, undefined, "a notice page carries no ok flag");
  assert.equal(await artifactCommentCount(w.db), 0, "nothing reached the thread store");
});

test("a real manual run still resolves, and its token still reaches the page's own answers", async () => {
  const w = await manualWorld();
  const opened = await resolveLinkToken(w.db, linksDeps(), w.token);
  assert.equal(opened.status, "ok", "a manual run's live token opens its page");
  assert.equal(opened.token.artifactId, ARTIFACT);
  assert.equal(opened.token.versionN, 1);
  assert.equal(opened.token.runId, MANUAL_RUN);
  assert.equal(opened.token.sendId, MANUAL_SEND);

  // The control for the test above: the same door, the same seed, a token of a real run. It is answered by
  // the page's own rules (here: a stale form nonce), never by the unknown page.
  const posted = await createDoorHandler(w.db, doorDeps())({
    op: "comment", token: w.token, text: "hello", formNonce: "0".repeat(64),
  });
  assert.notEqual(posted.status, 404, "a manual run's token is not the unknown page");
  assert.ok(!posted.html.includes(copyFor("en").unknownLink), "and carries no unknown line");
});