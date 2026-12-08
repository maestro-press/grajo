// "Private reports only" (C2): a project on the owner's file list can never reach the public listener,
// and its mail carries titles and severity only. Harness copied from reports-links.test.js.
//
// Harness: a real init-db'd scratch crow.db (so `project_spaces` is the real table, with its own slug
// column) copied per test, with the project rows a report names written by hand, the artifacts bundle's
// own tables added by its own `initArtifactsTables` (a version hold is a bundle row), real recipient
// seals through the approvals module, and the run, version and send rows written by hand so a test says
// exactly which version and which send a token opens. Nothing here sends anything and nothing starts a
// server.
import { test, before, after } from "node:test";
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { macToken } from "../servers/shared/token-mac.js";

const root = mkdtempSync(join(tmpdir(), "reports-private-only-"));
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
const { sealRunFromRows, setOwnerPublicOrigin } = await import("./helpers/report-mail-seal.mjs");
const {
  REPORTS_PUBLIC_ORIGIN_KEY, baseUrlOf, commentTierOf, hashToken, isAbsoluteHttpUrl, linkFor,
  mintLinkToken, projectSlug, publicLinkFor, publicOriginOf, reportPagePath, resolveLinkToken,
  revokeLinkTokens,
} = await import("../servers/gateway/reports/links.js");
const {
  approveGoLive, approveRecipient, listRecipients, liveSetFor, proposeRecipient, revokeRecipient, updateSettings,
} = await import("../servers/gateway/reports/approvals.js");
const { reportIsPrivate } = await import("../servers/gateway/reports/private-only.js");
const { deliver, deliverPending } = await import("../servers/gateway/reports/delivery.js");
const { createDoorHandler } = await import("../servers/gateway/reports/public-door.js");
const { defaultLayout } = await import("../servers/gateway/reports/email/default-layout.js");
const {
  readReportsPrivateProjects, isReportsPrivateProject, resetReportsPrivateWarning, reportsPrivatePath,
} = await import("../servers/shared/reports-private-scope.js");
const cli = await import("../scripts/cli/reports-private.mjs");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { approvalSeal, newApprovalNonce } = await import("../servers/gateway/reports/seal.js");

const PROJECT = 7;
const BASE = "https://crow.example.ts.net";
const REPORT_ID = "rpt-0123456789abcdef";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;
const DAY_MS = 86_400_000;
const ARTIFACT = "art-report-1";
const ORIGIN = "https://reports.example.com";
const RUN_A = "rrn-00000000000000a1";
const SEND_A = "rsd-00000000000000a1";
const RUN_B = "rrn-00000000000000b2";
const SEND_B = "rsd-00000000000000b2";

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
  setOwnerPublicOrigin(null);
  open.push(db);
  // The artifacts tables are bundle-owned, so init-db does not make them: a version hold needs them.
  await initArtifactsTables(db);
  return db;
}

async function addProject(db, { id = PROJECT, slug = "weekly-listings", uuid = id === PROJECT ? "a".repeat(32) : String(id).repeat(32).slice(0, 32) } = {}) {
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [id, uuid, slug, slug],
  });
}

function reportRow(over = {}) {
  return {
    id: REPORT_ID,
    project_id: PROJECT,
    comment_tier_default: "c",
    ...over,
  };
}

function runRow(over = {}) {
  return { id: RUN_ID, reportId: REPORT_ID, status: "ok", ...over };
}

function recipientRow(over = {}) {
  return { id: "rrc-0123456789abcdef", state: "approved", commentTier: null, ...over };
}

/* ------------------------------------------------------- the token harness */

/** The approvals seam: a fixed seed and clock, and no secret values to scrub. */
function approvalsDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [], ...over };
}

/** The link seam: the real artifacts store (holds), the real approval seed, and a fixed clock. */
function linksDeps(over = {}) {
  return { artifacts: { store: bundleStore }, approvals: approvalsDeps(), now: () => T0, ...over };
}

async function createReportRow(db, { title = "Weekly listings" } = {}) {
  const { id } = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title });
  return getReport(db, id);
}

/** A real approved recipient: `listRecipients` reports it `verified`, so a token can open it. */
async function approvedRecipient(db, reportId, { address = "alex@example.com", tier = null } = {}) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Alex", commentTier: tier, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

async function addRun(db, { id, reportId, trigger = "manual" }) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at)
          VALUES (?, ?, ?, 'owner', 'ok', ?)`,
    args: [id, reportId, trigger, T0],
  });
  // The run engine seals every run right before its delivery; these runs are fabricated, so seal here.
  if (trigger !== "preview") await sealRunFromRows(db, id, { now: T0 });
}

/** The artifact, its version and the run-to-version map row, which is what a token pins. */
async function addVersion(db, { artifactId = ARTIFACT, n, reportId, runId, trigger = "schedule", seal = true }) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [artifactId],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [artifactId, n],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, ?, '[]', ?)`,
    args: [artifactId, n, reportId, runId, trigger, T0],
  });
  // Re-seal the run with the version it wrote (`seal: false` stands for a row written by hand).
  const run = (await db.execute({ sql: `SELECT "trigger" FROM report_runs WHERE id = ?`, args: [runId] })).rows[0];
  if (seal && run && run.trigger !== "preview" && trigger !== "preview") await sealRunFromRows(db, runId, { now: T0 });
}

async function addSend(db, { id, runId, reportId, recipientId, status = "sent" }) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [id, runId, reportId, recipientId, status, T0, T0],
  });
}

/** The owner's public origin (an owner file now; `db` is kept so the call sites read as before). */
async function setOrigin(db, value) {
  void db;
  setOwnerPublicOrigin(value);
}

async function tokenRows(db) {
  return (await db.execute({
    sql: `SELECT id, report_id, recipient_id, run_id, send_id, artifact_id, version_n, token_hash,
                 scope, approval_nonce, created_at, revoked_at, expires_at
            FROM report_link_tokens ORDER BY created_at ASC, id ASC`,
    args: [],
  })).rows;
}

async function holdsFor(db, tokenId) {
  return (await db.execute({
    sql: "SELECT artifact_id, n, holder, until FROM artifact_version_holds WHERE holder = ?",
    args: [`report-link:${tokenId}`],
  })).rows;
}

/**
 * Seal one report live over the values its row holds now: the write `approveGoLive` makes, minus the
 * preview run and the sender a go-live insists on. A token only opens a report that is live over a seal
 * that still verifies (see THE REPORT'S OWN STANDING in links.js), so a test's world has to carry a real
 * seal or every resolve below would answer `unknown`.
 *
 * @param {object} db
 * @param {object} row the report row to seal (`id` and its current live-set values)
 * @returns {Promise<object>} the report row after the write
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
 * One report, one approved recipient, one finished run with the version it wrote, and the send row that
 * mail went out in. The report is made LIVE (see `goLive`): a token of a draft report is `unknown`.
 */
async function world({
  tier = "b", address = "alex@example.com", versionN = 1, runId = RUN_A, sendId = SEND_A,
  trigger = "schedule",
} = {}) {
  const db = await freshDb();
  const scheduleId = await addSchedule(db);
  const draft = await createReportRow(db);
  await updateReportColumns(db, draft.id, { schedule_id: scheduleId });
  const report = await goLive(db, await getReport(db, draft.id));
  const recipient = await approvedRecipient(db, report.id, { address, tier });
  await addRun(db, { id: runId, reportId: report.id });
  await addVersion(db, { n: versionN, reportId: report.id, runId, trigger });
  await addSend(db, { id: sendId, runId, reportId: report.id, recipientId: recipient.id });
  return { db, report, recipient, runId, sendId, run: { id: runId, reportId: report.id } };
}

/** Mint one token for a world's own run and send, the way delivery will once it mints. */
function mintFor(w, over = {}, deps = null) {
  return mintLinkToken(w.db, deps ?? linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: w.runId }, sendId: w.sendId, ...over,
  });
}

/**
 * Move one approved recipient to another tier and RE-MAKE its seal over the tier it now holds, keeping its
 * approval nonce. That is the shape a stored row has when a tier moved under a live token: the seal covers
 * the tier, so a test that measures the SCOPE rule alone re-seals, while the nonce binding stays out of the
 * way (a real owner's tier change through `proposeRecipient` also issues a fresh nonce, which kills the
 * token a second way).
 */
async function retierRecipient(db, recipientId, tier) {
  const { rows } = await db.execute({
    sql: "SELECT id, report_id, address, approval_nonce FROM report_recipients WHERE id = ?",
    args: [recipientId],
  });
  const row = rows[0];
  assert.ok(row && row.approval_nonce, "the row carries the nonce the token is bound to");
  const seal = approvalSeal("recipient", {
    reportId: String(row.report_id),
    recipientId: String(row.id),
    address: String(row.address),
    commentTier: tier == null ? "" : tier,
    nonce: String(row.approval_nonce),
  }, SEED);
  await db.execute({
    sql: "UPDATE report_recipients SET comment_tier = ?, approval_seal = ? WHERE id = ?",
    args: [tier, seal, row.id],
  });
}

/** Mint for one world's own run and send, with the REPORT row as it stands now (a default may have moved). */
async function mintForReportNow(w) {
  return mintLinkToken(w.db, linksDeps(), {
    report: await getReport(w.db, w.report.id),
    recipient: w.recipient,
    run: { id: w.runId },
    sendId: w.sendId,
  });
}


/* ------------------------------------------------------------------- the owner's file */

const HOME = process.env.CROW_HOME;
const SECRETS = join(HOME, "secrets");
const FILE = reportsPrivatePath(HOME);

function setList(slugs, { mode = 0o600, dirMode = 0o700 } = {}) {
  mkdirSync(SECRETS, { recursive: true });
  chmodSync(SECRETS, dirMode);
  const entries = slugs.map((slug) => (typeof slug === "string" ? { id: PROJECT, uuid: "a".repeat(32), slug } : slug));
  writeFileSync(FILE, JSON.stringify({ projects: entries }), { mode });
  chmodSync(FILE, mode);
}

function clearList() {
  rmSync(SECRETS, { recursive: true, force: true });
}

function withWarnings(fn) {
  const seen = [];
  const original = console.warn;
  console.warn = (m) => seen.push(String(m));
  resetReportsPrivateWarning();
  return Promise.resolve(fn(seen)).finally(() => { console.warn = original; resetReportsPrivateWarning(); });
}

const slugOnly = "weekly-listings";

test("no file is a normal state: no private projects", () => {
  clearList();
  assert.deepEqual(readReportsPrivateProjects({ crowHome: HOME }), { slugs: [], entries: [], fault: null });
  assert.equal(isReportsPrivateProject({ id: PROJECT, uuid: "a".repeat(32), slug: slugOnly }, { crowHome: HOME }), false);
});

test("a good file lists exactly its slugs", () => {
  setList([slugOnly, "other"]);
  assert.equal(isReportsPrivateProject({ id: PROJECT, uuid: "a".repeat(32), slug: slugOnly }, { crowHome: HOME }), true);
  assert.equal(isReportsPrivateProject({ id: 99, uuid: "z".repeat(32), slug: "unlisted" }, { crowHome: HOME }), false);
  clearList();
});

test("an unsafe file is a fault: every project is private, with ONE warning per process", async () => {
  await withWarnings(async (seen) => {
    const faults = [];
    setList([slugOnly], { mode: 0o644 });
    faults.push(readReportsPrivateProjects({ crowHome: HOME }).fault);
    clearList();
    setList([slugOnly], { dirMode: 0o755 });
    faults.push(readReportsPrivateProjects({ crowHome: HOME }).fault);
    clearList();
    mkdirSync(SECRETS, { mode: 0o700 });
    writeFileSync(join(SECRETS, "real.json"), JSON.stringify({ projects: [] }), { mode: 0o600 });
    symlinkSync(join(SECRETS, "real.json"), FILE);
    faults.push(readReportsPrivateProjects({ crowHome: HOME }).fault);
    clearList();
    setList([slugOnly]);
    writeFileSync(FILE, "not json", { mode: 0o600 });
    faults.push(readReportsPrivateProjects({ crowHome: HOME }).fault);
    writeFileSync(FILE, JSON.stringify({ projects: "x" }), { mode: 0o600 });
    faults.push(readReportsPrivateProjects({ crowHome: HOME }).fault);
    for (const f of faults) assert.ok(f, "each unsafe shape is a fault");
    assert.equal(isReportsPrivateProject("anything", { crowHome: HOME }), true, "fail closed for every project");
    assert.equal(isReportsPrivateProject(null, { crowHome: HOME }), true);
    assert.equal(seen.length, 1, "one warning");
    clearList();
  });
});

test("writing crow.db settings changes nothing", async () => {
  clearList();
  const w = await world({ tier: "b" });
  await addProject(w.db);
  await setOrigin(w.db, ORIGIN);
  for (const key of ["reports.private_only", "reports.private_projects", "private_only"]) {
    await w.db.execute({
      sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
      args: [key, JSON.stringify([slugOnly])],
    });
  }
  const minted = await mintFor(w);
  assert.ok(minted && minted.token, "a bot-writable row cannot make a project private");
});

/* ------------------------------------------------------------------- minting and the door */

test("no public token is minted for a private project's report, and the public probe says no", async () => {
  const w = await world({ tier: "b" });
  await addProject(w.db);
  await setOrigin(w.db, ORIGIN);
  setList([slugOnly]);
  assert.equal(await mintFor(w), null);
  assert.equal((await tokenRows(w.db)).length, 0, "no row written");
  assert.equal(await publicLinkFor(w.db, {
    report: w.report, recipient: w.recipient, run: w.run, sendId: w.sendId, deps: linksDeps(),
  }), null);
  assert.equal(await linkFor(w.db, {
    report: w.report, recipient: w.recipient, run: w.run, sendId: w.sendId, baseUrl: BASE, deps: linksDeps(),
  }), null);
  clearList();
});

test("a project that BECOMES private closes its live public link at once, as a missing token", async () => {
  const w = await world({ tier: "a" });
  await addProject(w.db);
  await setOrigin(w.db, ORIGIN);
  clearList();
  const minted = await mintFor(w);
  assert.ok(minted && minted.token);
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");

  setList([slugOnly]);
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });

  const handle = createDoorHandler(w.db, linksDeps());
  const forged = randomBytes(32).toString("base64url");
  const closed = await handle({ op: "view", token: minted.token });
  const missing = await handle({ op: "view", token: forged });
  assert.equal(closed.status, 404);
  assert.deepEqual(closed, missing, "exactly the answer a missing token gets");
  const comment = await handle({ op: "comment", token: minted.token, formNonce: "x", text: "hi" });
  assert.equal(comment.status, 404);

  clearList();
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok", "the file is the only switch");
});

test("an unusable file closes every public link (fail closed)", async () => {
  await withWarnings(async () => {
    const w = await world({ tier: "b" });
    await addProject(w.db);
    await setOrigin(w.db, ORIGIN);
    clearList();
    const minted = await mintFor(w);
    assert.ok(minted);
    setList([], { mode: 0o666 });
    assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
    assert.equal(await mintFor(w), null);
    clearList();
  });
});

/* ------------------------------------------------------------------- settings, recipients, go-live */

async function draftReport(db) {
  await addProject(db);
  return createReportRow(db);
}

async function senderReadyDeps() {
  return { ...approvalsDeps(), senderReady: async () => true };
}

test("a private project refuses full email, both and every public tier in settings", async () => {
  const db = await freshDb();
  const report = await draftReport(db);
  setList([slugOnly]);
  const deps = await senderReadyDeps();
  for (const mode of ["email_full", "both"]) {
    await assert.rejects(
      updateSettings(db, deps, { reportId: report.id, settings: { delivery_mode: mode }, actor: OWNER }),
      (err) => err.code === "private_project_full_email",
    );
  }
  for (const tier of ["a", "b"]) {
    await assert.rejects(
      updateSettings(db, deps, { reportId: report.id, settings: { comment_tier_default: tier }, actor: OWNER }),
      (err) => err.code === "private_project_public_tier",
    );
  }
  for (const mode of ["email_link", "crow_only"]) {
    await updateSettings(db, deps, { reportId: report.id, settings: { delivery_mode: mode }, actor: OWNER });
  }
  await updateSettings(db, deps, { reportId: report.id, settings: { comment_tier_default: "c" }, actor: OWNER });
  clearList();
  await updateSettings(db, deps, { reportId: report.id, settings: { delivery_mode: "email_full" }, actor: OWNER });
});

test("a private project does not approve a public-tier recipient, and still approves tier c", async () => {
  const db = await freshDb();
  const report = await draftReport(db);
  setList([slugOnly]);
  const a = await proposeRecipient(db, approvalsDeps(), {
    reportId: report.id, address: "a@example.com", displayName: "A", commentTier: "a", proposedBy: "owner",
  });
  await assert.rejects(
    approveRecipient(db, approvalsDeps(), { recipientId: a.id, actor: OWNER }),
    (err) => err.code === "private_project_public_tier",
  );
  const c = await proposeRecipient(db, approvalsDeps(), {
    reportId: report.id, address: "c@example.com", displayName: "C", commentTier: "c", proposedBy: "owner",
  });
  assert.equal((await approveRecipient(db, approvalsDeps(), { recipientId: c.id, actor: OWNER })).state, "approved");
  clearList();
});

test("go-live refuses a private project's full email and public tier before any other check", async () => {
  const db = await freshDb();
  const report = await draftReport(db);
  setList([slugOnly]);
  await updateReportColumns(db, report.id, { delivery_mode: "both" });
  await assert.rejects(
    approveGoLive(db, approvalsDeps(), { reportId: report.id, previewRunId: "prv-x", actor: OWNER }),
    (err) => err.code === "private_project_full_email",
  );
  await updateReportColumns(db, report.id, { delivery_mode: "email_link", comment_tier_default: "b" });
  await assert.rejects(
    approveGoLive(db, approvalsDeps(), { reportId: report.id, previewRunId: "prv-x", actor: OWNER }),
    (err) => err.code === "private_project_public_tier",
  );
  await updateReportColumns(db, report.id, { comment_tier_default: "c" });
  await assert.rejects(
    approveGoLive(db, approvalsDeps(), { reportId: report.id, previewRunId: "prv-x", actor: OWNER }),
    (err) => err.code === "preview_missing", "an allowed shape reaches the ordinary checks",
  );
  clearList();
});

/* ------------------------------------------------------------------- delivery */

function deliveryDeps(over = {}) {
  return {
    approvals: approvalsDeps(), now: () => T0, getSecrets: () => [], baseUrl: BASE,
    notify: async () => null, holdVersion: async () => ({}), sendMail: async () => ({ status: "sent" }),
    ...over,
  };
}

async function deliverIn(w, { reportOver = {}, items, document, deps = {} }) {
  const calls = [];
  const notes = [];
  const counts = await deliver(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
    ...deps,
  }), {
    report: { ...w.report, ...reportOver },
    run: { ...w.run, trigger: "schedule", status: "ok", late: 0 },
    live: null,
    status: "ok",
    artifactVersion: null,
    result: { items, document, allowedLinks: [] },
  });
  return { calls, notes, counts };
}

const ITEMS = [
  { title: "OpenSSL RCE on host-a", severity: "critical", detail: "SECRET-EXPLOIT-DETAIL", links: [{ url: "https://x.example/c" }] },
  { title: "Kernel update pending", severity: "weird-value", detail: "MORE-DETAIL" },
];
const DOC = { markdown: "# Report\n\nSECRET-EXPLOIT-DETAIL in the table" };

test("delivery re-checks: a private project whose mode is full email sends nothing and raises the failed notice", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  setList([slugOnly]);
  for (const mode of ["email_full", "both"]) {
    const out = await deliverIn(w, { reportOver: { delivery_mode: mode }, items: ITEMS, document: DOC });
    assert.equal(out.calls.length, 0, `${mode}: nothing sent`);
    const failed = out.notes.find((n) => /failed|did not/i.test(n.title) || n.essential);
    assert.ok(failed, "the owner is told");
    assert.match(String(failed.body), /private reports only/);
    assert.equal(failed.metadata.reason, "private_project_full_email");
  }
  clearList();
});

test("delivery re-checks the recipient tier of a private project", async () => {
  const w = await world({ tier: "b" });
  await addProject(w.db);
  setList([slugOnly]);
  const out = await deliverIn(w, { reportOver: { delivery_mode: "email_link" }, items: ITEMS, document: DOC });
  assert.equal(out.calls.length, 0);
  assert.equal(out.notes.find((n) => n.metadata && n.metadata.reason)?.metadata.reason, "private_project_public_tier");
  clearList();
});

test("a private project's allowed mail carries titles and severity only", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  setList([slugOnly]);
  // A run nobody has mailed yet (the world's own run already has its send row).
  await addRun(w.db, { id: RUN_B, reportId: w.report.id });
  w.run = { id: RUN_B, reportId: w.report.id };
  const out = await deliverIn(w, { reportOver: { delivery_mode: "email_link" }, items: ITEMS, document: DOC });
  assert.equal(out.calls.length, 1, JSON.stringify([out.counts, out.notes]));
  const { html, text } = out.calls[0];
  for (const body of [html, text]) {
    assert.ok(body.includes("OpenSSL RCE on host-a"));
    assert.ok(body.includes("Kernel update pending"));
    assert.ok(body.includes("critical"));
    assert.ok(!body.includes("SECRET-EXPLOIT-DETAIL"));
    assert.ok(!body.includes("MORE-DETAIL"));
    assert.ok(!body.includes("weird-value"), "an unknown severity is left off");
    assert.ok(!body.includes("x.example"));
  }
  clearList();
});

test("crow_only on a private project is still allowed (and sends nothing)", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  setList([slugOnly]);
  const out = await deliverIn(w, { reportOver: { delivery_mode: "crow_only" }, items: ITEMS, document: DOC });
  assert.equal(out.calls.length, 0);
  assert.ok(!out.notes.some((n) => n.metadata && n.metadata.reason));
  clearList();
});

/* ------------------------------------------------------------------- the layout */

test("the layout's private flag never renders the document, whatever the mode", () => {
  const mail = defaultLayout({
    report: { title: "Security: daily" },
    run: { status: "ok" },
    document: DOC,
    link: `${BASE}/dashboard/x`,
    deliveryMode: "email_full",
    tier: "c",
    private: true,
    privateItems: ITEMS,
  });
  assert.ok(!mail.html.includes("SECRET-EXPLOIT-DETAIL") && !mail.text.includes("SECRET-EXPLOIT-DETAIL"));
  assert.match(mail.text, /\[critical\] OpenSSL RCE on host-a/);
  assert.match(mail.text, /^- Kernel update pending$/m);
  assert.ok(mail.text.includes(`${BASE}/dashboard/x`), "the link footer stays");
  const plain = defaultLayout({
    report: { title: "T" }, run: { status: "ok" }, document: DOC, link: `${BASE}/p`,
    deliveryMode: "email_full", tier: "c",
  });
  assert.ok(plain.text.includes("SECRET-EXPLOIT-DETAIL"), "a normal report is unchanged");
});

/* ------------------------------------------------------------------- bot-writable rows */

const UUID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const setEntries = (entries) => {
  mkdirSync(SECRETS, { recursive: true });
  chmodSync(SECRETS, 0o700);
  writeFileSync(FILE, JSON.stringify({ projects: entries }), { mode: 0o600 });
  chmodSync(FILE, 0o600);
};

test("a renamed slug (uuid and id unchanged) is still private", async () => {
  const w = await world({ tier: "b" });
  await addProject(w.db);
  setEntries([{ id: PROJECT, uuid: UUID, slug: slugOnly }]);
  await w.db.execute({ sql: "UPDATE project_spaces SET slug = 'renamed' WHERE id = ?", args: [PROJECT] });
  assert.equal(await reportIsPrivate(w.db, w.report), true);
  clearList();
});

test("a changed uuid and slug is still private by id; a changed project_id is private by uuid or slug", async () => {
  const w = await world({ tier: "b" });
  await addProject(w.db);
  await addProject(w.db, { id: 8, slug: "elsewhere" });
  // listed by uuid and slug only (the id is another number): the project's uuid still matches
  setEntries([{ id: 999, uuid: UUID, slug: "old-name" }]);
  await w.db.execute({ sql: "UPDATE project_spaces SET slug = 'new-name' WHERE id = ?", args: [PROJECT] });
  assert.equal(await reportIsPrivate(w.db, w.report), true, "uuid unchanged, slug changed");
  // slug-only match (the uuid was changed): still private
  setEntries([{ id: 999, uuid: "ffffffffffffffffffffffffffffffff", slug: "new-name" }]);
  assert.equal(await reportIsPrivate(w.db, w.report), true, "slug matches");
  // the report repointed at a non-private project: its id is listed, so the report row alone decides
  setEntries([{ id: PROJECT, uuid: UUID, slug: slugOnly }]);
  assert.equal(await reportIsPrivate(w.db, { ...w.report, project_id: 8 }), false, "a repointed row alone is another project");
  clearList();
});

test("a project_id repointed on a LIVE report breaks the seal, and its public link is refused", async () => {
  const w = await world({ tier: "a" });
  await addProject(w.db);
  await addProject(w.db, { id: 8, slug: "elsewhere" });
  await setOrigin(w.db, ORIGIN);
  clearList();
  const minted = await mintFor(w);
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");
  // the project becomes private afterwards, then a bot repoints the report
  setEntries([{ id: PROJECT, uuid: UUID, slug: slugOnly }]);
  await w.db.execute({ sql: "UPDATE reports SET project_id = 8 WHERE id = ?", args: [w.report.id] });
  const moved = await getReport(w.db, w.report.id);
  const { sealVerifies } = await import("../servers/gateway/reports/approvals.js");
  assert.equal(await sealVerifies(w.db, approvalsDeps(), moved), false, "project_id is inside the live seal");
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
  clearList();
});

test("a missing project row with a non-empty list is private; an empty list is not", async () => {
  const db = await freshDb();
  setEntries([{ id: 1, uuid: "b".repeat(32), slug: "some" }]);
  assert.equal(await reportIsPrivate(db, { project_id: 4242 }), true, "no such row");
  assert.equal(await reportIsPrivate(db, { project_id: null }), true, "no project id");
  setEntries([]);
  assert.equal(await reportIsPrivate(db, { project_id: 4242 }), false);
  clearList();
  assert.equal(await reportIsPrivate(db, { project_id: 4242 }), false);
});

test("a database error during the lookup is private", async () => {
  setEntries([{ id: 1, uuid: "b".repeat(32), slug: "some" }]);
  const broken = { execute: async () => { throw new Error("db gone"); } };
  assert.equal(await reportIsPrivate(broken, { project_id: 5 }), true);
  clearList();
});

test("a bare-slug file (no integer id) fails closed with one warning", async () => {
  await withWarnings(async (seen) => {
    mkdirSync(SECRETS, { recursive: true });
    chmodSync(SECRETS, 0o700);
    writeFileSync(FILE, JSON.stringify({ projects: [slugOnly] }), { mode: 0o600 });
    const state = readReportsPrivateProjects({ crowHome: HOME });
    assert.match(state.fault, /no project id/);
    assert.equal(isReportsPrivateProject({ id: 1, uuid: "x", slug: "other" }, { crowHome: HOME }), true);
    writeFileSync(FILE, JSON.stringify({ projects: [{ uuid: "a", slug: slugOnly }] }), { mode: 0o600 });
    assert.ok(readReportsPrivateProjects({ crowHome: HOME }).fault, "an object with no id too");
    assert.equal(seen.length, 1);
    const listed = await runCli(["list"]);
    assert.equal(listed.code, 2);
    assert.match(listed.err, /run set again/);
    const fixed = await runCli(["set", slugOnly]);
    assert.equal(fixed.code, 0, "set rewrites it in the new shape");
    assert.equal(readReportsPrivateProjects({ crowHome: HOME }).fault, null);
    clearList();
  });
});

test("no list file is normal even when the secrets directory is loosened", async () => {
  await withWarnings(async (seen) => {
    clearList();
    mkdirSync(SECRETS, { recursive: true });
    chmodSync(SECRETS, 0o755);
    assert.deepEqual(readReportsPrivateProjects({ crowHome: HOME }), { slugs: [], entries: [], fault: null });
    const w = await world({ tier: "b" });
    await addProject(w.db);
    assert.equal(await reportIsPrivate(w.db, w.report), false);
    assert.equal(seen.length, 0, "no warning");
    // a present file under that loosened directory IS a fault
    writeFileSync(FILE, JSON.stringify({ projects: [] }), { mode: 0o600 });
    assert.match(readReportsPrivateProjects({ crowHome: HOME }).fault, /not owner-only/);
    clearList();
  });
});

test("an unusable list is refused with its own code and notice, not 'private reports only'", async () => {
  await withWarnings(async () => {
    const w = await world({ tier: "c" });
    await addProject(w.db);
    setList([], { mode: 0o666 });
    const out = await deliverIn(w, { reportOver: { delivery_mode: "email_full" }, items: ITEMS, document: DOC });
    assert.equal(out.calls.length, 0);
    const note = out.notes.find((n) => n.metadata && n.metadata.reason);
    assert.equal(note.metadata.reason, "private_list_unusable");
    assert.match(note.body, /private-reports list is unusable/);
    assert.ok(!/allows private reports only/.test(note.body));
    const db = await freshDb();
    const report = await draftReport(db);
    await assert.rejects(
      updateSettings(db, await senderReadyDeps(), { reportId: report.id, settings: { delivery_mode: "email_full" }, actor: OWNER }),
      (err) => err.code === "private_list_unusable",
    );
    clearList();
  });
});

test("a paused report repointed at another project does not reopen a public link", async () => {
  const w = await world({ tier: "a" });
  await addProject(w.db);
  await addProject(w.db, { id: 8, slug: "elsewhere" });
  await setOrigin(w.db, ORIGIN);
  clearList();
  const minted = await mintFor(w);
  await updateReportColumns(w.db, w.report.id, { status: "paused", pause_reason: "owner" });
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok", "paused, seal kept: view");
  setEntries([{ id: PROJECT, uuid: UUID, slug: slugOnly }, { id: 55, uuid: "c".repeat(32), slug: "other-private" }]);
  await w.db.execute({ sql: "UPDATE reports SET project_id = 8 WHERE id = ?", args: [w.report.id] });
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
  clearList();
});

test("the door's own check answers 404 even when the resolver does not refuse", async () => {
  const w = await world({ tier: "a" });
  await addProject(w.db);
  setList([slugOnly]);
  const resolveLinkToken = async () => ({
    status: "ok",
    token: { id: "t", reportId: w.report.id, scope: "comment", artifactId: ARTIFACT, versionN: 1 },
    report: w.report,
    recipient: w.recipient,
  });
  const handle = createDoorHandler(w.db, { ...linksDeps(), resolveLinkToken });
  const tok = randomBytes(32).toString("base64url");
  assert.equal((await handle({ op: "view", token: tok })).status, 404);
  assert.equal((await handle({ op: "comment", token: tok, formNonce: "x", text: "hi" })).status, 404);
  clearList();
});

test("an unverified bot-inserted tier-a recipient cannot block a private report's sends", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  await w.db.execute({
    sql: `INSERT INTO report_recipients (id, report_id, address, comment_tier, state, proposed_by, approval_nonce, approval_seal, created_at)
          VALUES ('rrc-bogus00000000aa', ?, 'evil@example.com', 'a', 'approved', 'bot', 'n', 'bogus', ?)`,
    args: [w.report.id, T0],
  });
  setList([slugOnly]);
  await addRun(w.db, { id: RUN_B, reportId: w.report.id });
  w.run = { id: RUN_B, reportId: w.report.id };
  const out = await deliverIn(w, { reportOver: { delivery_mode: "email_link" }, items: ITEMS, document: DOC });
  assert.equal(out.calls.length, 1, JSON.stringify([out.counts, out.notes]));
  clearList();
});

test("deliverPending on a private report with a refused mode settles its rows private_project and mails nothing", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  setList([slugOnly]);
  await updateReportColumns(w.db, w.report.id, { delivery_mode: "both" });
  await addRun(w.db, { id: RUN_B, reportId: w.report.id });
  await addSend(w.db, { id: "rsd-00000000000000c3", runId: RUN_B, reportId: w.report.id, recipientId: w.recipient.id, status: "pending" });
  const calls = [];
  const notes = [];
  const counts = await deliverPending(w.db, deliveryDeps({
    sendMail: async (_d, _x, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_d, n) => { notes.push(n); },
  }), { reportId: w.report.id, runId: RUN_B });
  assert.equal(calls.length, 0);
  assert.equal(counts.sent, 0);
  const rows = (await w.db.execute({ sql: "SELECT status, reason FROM report_sends WHERE id = ?", args: ["rsd-00000000000000c3"] })).rows;
  assert.deepEqual({ ...rows[0] }, { status: "refused", reason: "private_project" });
  assert.ok(notes.some((n) => n.metadata && n.metadata.reason === "private_project_full_email"));
  clearList();
});

test("a first send judges the project the VERIFIED live set names, not the row's", async () => {
  const w = await world({ tier: "c" });
  await addProject(w.db);
  // The project the live set names is the private one; the row delivery is handed names another project.
  await addProject(w.db, { id: 8, slug: "secret-project", uuid: "b".repeat(32) });
  setEntries([{ id: 8, uuid: "b".repeat(32), slug: "secret-project" }]);
  assert.equal(await reportIsPrivate(w.db, w.report), false, "the row's own project is not private");
  assert.equal(await reportIsPrivate(w.db, { ...w.report, project_id: 8 }), true, "the live set's is");
  const calls = [];
  const notes = [];
  const counts = await deliver(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
  }), {
    report: { ...w.report, delivery_mode: "both" },
    run: { ...w.run, trigger: "schedule", status: "ok", late: 0 },
    live: { deliveryMode: "both", commentTierDefault: "c", projectId: 8 },
    status: "ok",
    artifactVersion: null,
    result: { items: ITEMS, document: DOC, allowedLinks: [] },
  });
  assert.equal(calls.length, 0, JSON.stringify([counts, notes]));
  assert.equal(counts.sent, 0);
  assert.equal(notes.find((n) => n.metadata && n.metadata.reason)?.metadata.reason, "private_project_full_email");
  clearList();
});

/* ------------------------------------------------------------------- the owner CLI */

function fakeDb(known) {
  return {
    execute: async ({ args }) => ({ rows: known.includes(args[0]) ? [{ id: 7, uuid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", slug: args[0] }] : [] }),
    close() {},
  };
}

function runCli(argv, known = [slugOnly]) {
  let out = "";
  let err = "";
  return cli.main({
    argv,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    createDb: () => fakeDb(known),
  }).then((code) => ({ code, out, err }));
}

test("the CLI sets, lists and clears, and refuses an unknown slug without writing", async () => {
  clearList();
  const refused = await runCli(["set", `${slugOnly},nope`]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /not an active project: nope/);
  assert.equal(existsSync(FILE), false);

  const ok = await runCli(["set", slugOnly]);
  assert.equal(ok.code, 0);
  assert.equal(statSync(FILE).mode & 0o777, 0o600);
  assert.equal(statSync(SECRETS).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(FILE, "utf8")), {
    projects: [{ id: 7, uuid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", slug: slugOnly }],
  });
  assert.equal((await runCli(["list"])).out, `${slugOnly}\n`);

  const cleared = await runCli(["clear"]);
  assert.equal(cleared.code, 0);
  assert.equal(existsSync(FILE), false);
  assert.equal((await runCli(["list"])).out, "");
  assert.equal((await runCli(["bogus"])).code, 1);
  clearList();
});
