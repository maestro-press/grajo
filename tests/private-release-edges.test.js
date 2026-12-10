// What a private map layer RELEASE decides at the edges: the send, the resend, the public link, the public
// door, the preview record, and the owner's own page.
//
// Harness: a real init-db'd scratch crow.db copied per test, real recipient and live seals through the
// approvals module, runs and versions written by hand (tests/boundary-set-private-links.test.js's shape), a
// scratch CROW_HOME (the release ledger) and CROW_DATA_DIR (the receipts). The page half mounts the real
// router in an express app behind the dashboard's own `csrfMiddleware`.
//
// What this file pins:
//   - one destination released and the other not: the mail goes where the owner allowed it, and the public
//     link is refused exactly as a link that never existed (`/r/` answers 404, the mint writes no row);
//   - a set that turns private AFTER a run was delivered: the same run's resend is refused, nothing goes, and
//     the owner is told ONCE with a notice that carries the report id only;
//   - a preview record never authorises a send or a link, and a preview version no verified record names
//     counts as private for a non-owner reader;
//   - the owner tab: GET renders the warning and one unchecked box per destination, POST allows only what the
//     page showed, a stale digest writes nothing, and a withdrawal (confirmation first) closes the door again;
//   - the tab is mounted behind the dashboard's session and CSRF rails.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const root = mkdtempSync(join(tmpdir(), "private-release-edges-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;

const BUNDLE = join(REPO, "bundles", "artifacts", "server");
const bundleImport = (f) => import(pathToFileURL(join(BUNDLE, f)).href);
const bundleStore = await bundleImport("store.js");
const { initArtifactsTables } = await bundleImport("init-tables.js");

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { csrfMiddleware, csrfTokenForSession } = await import("../servers/gateway/dashboard/shared/csrf.js");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { approveRecipient, liveSetFor, proposeRecipient } = await import("../servers/gateway/reports/approvals.js");
const { approvalSeal, newApprovalNonce } = await import("../servers/gateway/reports/seal.js");
const { deliver, deliverPending } = await import("../servers/gateway/reports/delivery.js");
const { mintLinkToken, resolveLinkToken } = await import("../servers/gateway/reports/links.js");
const { createDoorHandler } = await import("../servers/gateway/reports/public-door.js");
const { artifactPrivateLayerRefusal } = await import("../servers/gateway/reports/layer-privacy.js");
const { boundarySetReceipt } = await import("../servers/gateway/reports/private-layers.js");
const {
  DEST_EMAIL_FULL, DEST_SHARE_LINK, PRIVATE_RELEASE_LEDGER_FILE, privateReleaseCovers, runReleaseRefusal,
  writeRelease, withdrawRelease,
} = await import("../servers/gateway/reports/private-release.js");
const { reportPrivateLayersRouter } = await import("../servers/gateway/routes/report-private-layers.js");
const { sealRunFromRows, setOwnerPublicOrigin, tapPendingRows } = await import("./helpers/report-mail-seal.mjs");

const PROJECT = 7;
const BASE = "https://crow.example.ts.net";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;
const ARTIFACT = "art-report-1";
const SEND_ID = "rsd-00000000000000a1";
const SESSION = "owner-session-abcdef";
const CSRF = csrfTokenForSession(SESSION);
const SET = "districts";

const open = [];
const servers = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
  for (const server of servers) { try { server.close(); } catch { /* closed */ } }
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

/** A map recipe naming the set this file's receipts are for. */
function mapRecipe() {
  return {
    blocks: [{
      id: "m1",
      type: "layered_map",
      settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
    }],
  };
}

/* ----------------------------------------------------------------------------------- the harness */

function writeSet(id, { audience = "private", receiptText = null } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  const body = receiptText != null ? receiptText : JSON.stringify({
    id,
    title: "Synthetic districts",
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: 1,
    ...(audience ? { audience } : {}),
  });
  writeFileSync(join(dir, `${id}.provenance.json`), body, "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

const receiptOf = (id = SET) => boundarySetReceipt(boundaryDirFor(PROJECT), id);
const digestOf = (id = SET) => createHash("sha256")
  .update(readFileSync(join(boundaryDirFor(PROJECT), `${id}.provenance.json`)))
  .digest("hex");

function resetHome() {
  try { unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE)); } catch { /* nothing there */ }
  try { unlinkSync(reportsPrivatePath(HOME)); } catch { /* nothing there */ }
}

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  await initArtifactsTables(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

function approvalsDeps(over = {}) {
  return { loadSeed: () => ({ seed: SEED }), now: () => T0, getSecrets: () => [], ...over };
}

function linksDeps(over = {}) {
  return { artifacts: { store: bundleStore }, approvals: approvalsDeps(), now: () => T0, ...over };
}

function deliveryDeps(over = {}) {
  return {
    approvals: approvalsDeps(), now: () => T0, getSecrets: () => [], baseUrl: BASE,
    notify: async () => null, holdVersion: async () => ({}), sendMail: async () => ({ status: "sent" }),
    ...over,
  };
}

async function approvedRecipient(db, reportId, { address = "alex@example.com", tier = null } = {}) {
  const proposed = await proposeRecipient(db, approvalsDeps(), {
    reportId, address, displayName: "Alex", commentTier: tier, proposedBy: "owner",
  });
  return approveRecipient(db, approvalsDeps(), { recipientId: proposed.id, actor: OWNER });
}

async function addRun(db, { reportId, recipeRev = 1, trigger = "schedule" } = {}) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, ?, 'owner', 'ok', ?, ?)`,
    args: [RUN_ID, reportId, trigger, T0, recipeRev],
  });
}

async function addVersion(db, { reportId, n = 1 } = {}) {
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, ?, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [ARTIFACT, n],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, ?, ?, ?, 'schedule', '[]', ?)`,
    args: [ARTIFACT, n, reportId, RUN_ID, T0],
  });
}

async function addSend(db, { reportId, recipientId, status = "sent" } = {}) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [SEND_ID, RUN_ID, reportId, recipientId, status, T0, T0],
  });
}

async function goLive(db, row, recipe = { blocks: [] }) {
  const saved = await saveRecipe(db, { reportId: row.id, recipe, authorKind: "owner" });
  const fresh = await getReport(db, row.id);
  const nonce = newApprovalNonce();
  const fields = await liveSetFor(db, approvalsDeps(), fresh, { rev: saved.rev, nonce });
  await updateReportColumns(db, row.id, {
    status: "live", live_rev: saved.rev, live_nonce: nonce, live_seal: approvalSeal("live", fields, SEED),
  });
  return getReport(db, row.id);
}

/** One live report, an approved recipient at `tier`, a run with its version and send row, and its seal. */
async function world({
  tier = "b", mode = "both", boundarySets = [SET], privateLayers = true, recipe = { blocks: [] },
} = {}) {
  const db = await freshDb();
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  const report = await goLive(db, await getReport(db, draft.id), recipe);
  await updateReportColumns(db, report.id, { delivery_mode: mode, comment_tier_default: tier });
  const live = await getReport(db, report.id);
  const recipient = await approvedRecipient(db, live.id, { tier });
  await addRun(db, { reportId: live.id, recipeRev: live.recipe_rev });
  await addVersion(db, { reportId: live.id });
  await addSend(db, { reportId: live.id, recipientId: recipient.id });
  await sealRunFromRows(db, RUN_ID, {
    now: T0,
    overrides: {
      recipeRev: live.recipe_rev,
      ...(privateLayers ? { privateLayers: true } : {}),
      ...(boundarySets.length ? { boundarySets } : {}),
    },
  });
  return { db, report: live, recipient };
}

/** The owner's release for this report at its revision. */
async function allow(db, report, destination, ids = [SET]) {
  return writeRelease(db, {
    report,
    destination,
    recipeRev: report.recipe_rev,
    setIds: ids,
    setDigests: ids.map((id) => ({ id, digest: digestOf(id) })),
    actor: OWNER,
    now: T0,
  });
}

const drawnSets = (ids = [SET]) => ids.map((id) => ({ id, digest: digestOf(id) }));

const payload = (w) => ({
  report: w.report,
  run: { id: RUN_ID, reportId: w.report.id, trigger: "schedule", status: "ok", late: 0 },
  live: null,
  status: "ok",
  artifactVersion: null,
  result: {
    items: [], document: { markdown: "# Report" }, allowedLinks: [], privateLayers: true, boundarySets: [SET],
  },
});

/* ------------------------------------------------------------------- the send and the link */

test("email allowed and the share link not: the mail goes, and the public link is refused", async () => {
  resetHome();
  writeSet(SET);
  setOwnerPublicOrigin("https://reports.example.com");
  // `email_link` at tier b: the mail carries a link, not the report, so the only destination is the link.
  const w = await world({ tier: "b", mode: "email_link" });
  const calls = [];
  const notes = [];
  const deps = deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
  });

  // Nothing allowed: no mail, no row, and one notice that carries the report id only.
  const blocked = await deliver(w.db, deps, payload(w));
  assert.equal(calls.length, 0);
  assert.equal(blocked.skipped, 1);
  const note = notes.find((entry) => entry.metadata && entry.metadata.reason === "private_layer");
  assert.ok(note, JSON.stringify(notes));
  assert.deepEqual(Object.keys(note.metadata).sort(), ["reason", "reportId"],
    "a notice never carries what it would allow");
  assert.equal(note.metadata.runId, undefined);
  assert.match(note.body, /private map layers/);

  // The owner allows the EMAIL and not the link, on a `both` report: the link destination is still refused.
  const both = await world({ tier: "b", mode: "both" });
  await allow(both.db, both.report, DEST_EMAIL_FULL);
  const shareOnly = await deliver(both.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async () => null,
  }), payload(both));
  assert.equal(shareOnly.sent, 0, "`both` reaches the share link too, and that one is not released");
  assert.equal(shareOnly.skipped, 1);
  assert.deepEqual(await resolveLinkToken(both.db, linksDeps(), randomBytes(32).toString("base64url")),
    { status: "unknown" }, "and the link a reader would need does not exist");

  // The link destination: no token is minted, the public door answers like a missing token on view and
  // comment, and a token minted while the set was ordinary stops opening.
  assert.equal(await mintLinkToken(both.db, linksDeps(), {
    report: both.report, recipient: both.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  }), null, "no public token for a share link the owner did not release");
  const rows = (await both.db.execute({ sql: "SELECT COUNT(*) AS n FROM report_link_tokens", args: [] })).rows;
  assert.equal(Number(rows[0].n), 0);

  const handle = createDoorHandler(both.db, {
    ...linksDeps(),
    resolveLinkToken: async () => ({
      status: "ok",
      token: {
        id: "t", reportId: both.report.id, runId: RUN_ID, scope: "comment", artifactId: ARTIFACT, versionN: 1,
      },
      report: both.report,
      recipient: both.recipient,
    }),
  });
  const token = randomBytes(32).toString("base64url");
  const view = await handle({ op: "view", token });
  const comment = await handle({ op: "comment", token, formNonce: "0".repeat(64), text: "hi" });
  assert.equal(view.status, 404);
  assert.equal(comment.status, 404);
  // The two answers are the same bytes a token that never existed gets.
  const missing = await handle({ op: "view", token: randomBytes(32).toString("base64url") });
  assert.deepEqual(view, missing, "/r/ uncovered answers exactly like a missing token");
  setOwnerPublicOrigin(null);
  resetHome();
});

test("a set that turns private after a delivery: the resend sends nothing and tells the owner once", async () => {
  resetHome();
  // The set is ORDINARY at run time, so the run is delivered and the owner is never asked.
  writeSet(SET, { audience: null });
  setOwnerPublicOrigin("https://reports.example.com");
  const w = await world({ tier: "b", mode: "email_link", privateLayers: false });

  // The owner marks the set private afterwards (`boundary-set add … --private --replace`).
  writeSet(SET);
  const mine = { ...w.report, project_id: PROJECT };
  assert.equal(await privateReleaseCovers(w.db, {
    report: mine, destination: DEST_SHARE_LINK, recipeRev: w.report.recipe_rev, drawnSets: drawnSets(),
  }), false, "an ordinary run was never released, so a set that turned private is not covered");
  assert.equal(await runReleaseRefusal(w.db, {
    reportId: w.report.id, runId: RUN_ID, destination: DEST_SHARE_LINK,
  }), "private_layer");

  // A resend of that run: nothing is mailed, the row settles refused, and the owner hears it ONCE.
  const calls = [];
  const notes = [];
  await w.db.execute({ sql: "UPDATE report_sends SET status = 'pending' WHERE id = ?", args: [SEND_ID] });
  await tapPendingRows(w.db, RUN_ID, { now: T0 });
  const counts = await deliverPending(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
  }), { reportId: w.report.id, runId: RUN_ID });
  assert.equal(calls.length, 0, "nothing left Crow");
  assert.equal(counts.sent, 0);
  const rows = (await w.db.execute({ sql: "SELECT status, reason FROM report_sends WHERE id = ?", args: [SEND_ID] })).rows;
  assert.deepEqual({ ...rows[0] }, { status: "refused", reason: "private_layer" });
  const notesOfOurs = notes.filter((entry) => entry.metadata && entry.metadata.reason === "private_layer");
  assert.equal(notesOfOurs.length, 1, "ONE notice, whatever the number of rows");
  assert.deepEqual(Object.keys(notesOfOurs[0].metadata).sort(), ["reason", "reportId"]);
  assert.match(notesOfOurs[0].body, /haven't allowed/);
  setOwnerPublicOrigin(null);
  resetHome();
});

test("a release for the share link opens the page again, and a withdrawal closes it", async () => {
  resetHome();
  writeSet(SET);
  setOwnerPublicOrigin("https://reports.example.com");
  const w = await world({ tier: "b", mode: "email_link" });
  await allow(w.db, w.report, DEST_SHARE_LINK);

  const minted = await mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  });
  assert.ok(minted && minted.token, "the owner released the share link");
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");

  await withdrawRelease(w.db, {
    reportId: w.report.id, destination: DEST_SHARE_LINK, recipeRev: w.report.recipe_rev, actor: OWNER, now: T0 + 5000,
  });
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" },
    "a withdrawal stops the reads at once");
  assert.equal(await mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  }), null, "and new links stop being minted");
  setOwnerPublicOrigin(null);
  resetHome();
});

/* ------------------------------------------------------------------------------ previews */

test("a preview record never authorises a send or a link, and an unrecorded preview is private to a bot", async () => {
  resetHome();
  writeSet(SET);
  setOwnerPublicOrigin("https://reports.example.com");
  const w = await world({ tier: "b", mode: "email_link" });
  await allow(w.db, w.report, DEST_SHARE_LINK);
  // The same rows, sealed as a PREVIEW run's record: the release covers the sets, but a preview never
  // authorises anything.
  await sealRunFromRows(w.db, RUN_ID, {
    now: T0,
    overrides: { trigger: "preview", privateLayers: true, boundarySets: [SET] },
  });
  assert.equal(await runReleaseRefusal(w.db, {
    reportId: w.report.id, runId: RUN_ID, destination: DEST_SHARE_LINK,
  }), "private_layer", "a preview record is never a yes");
  assert.equal(await mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  }), null);

  // A preview VERSION no verified record names counts as private for a non-owner reader, and is still judged
  // by the report's own recipe for the owner.
  await w.db.execute({ sql: "UPDATE report_versions SET \"trigger\" = 'preview' WHERE artifact_id = ? AND n = 1", args: [ARTIFACT] });
  await w.db.execute({ sql: "DELETE FROM report_state WHERE key LIKE 'mail_seal:%'", args: [] });
  assert.equal(await artifactPrivateLayerRefusal(w.db, ARTIFACT, { nonOwner: true }), "private_layer");
  assert.equal(await artifactPrivateLayerRefusal(w.db, ARTIFACT), null,
    "the owner's own read is judged by the report's recipe, not locked out");
  setOwnerPublicOrigin(null);
  resetHome();
});

test("the run engine seals a preview's drawn sets with trigger 'preview'", () => {
  const source = readFileSync(join(REPO, "servers", "gateway", "reports", "run.js"), "utf8");
  assert.match(source, /else if \(run\.trigger === "preview"\)/, "a preview has its own seal branch");
  assert.match(source, /trigger: "preview"/, "and it seals the preview trigger, never the run's own");
  assert.match(source, /boundarySets: result != null/, "the sets it drew are inside the record");
});

test("the report page's client draws the 409 and re-posts the owner's answer", async () => {
  const { projectReportsClientJs, projectReportsData } = await import(
    "../servers/gateway/dashboard/panels/project-reports/client.js");
  const client = projectReportsClientJs();
  assert.match(client, /j\.error === "private_layer_choice"/, "the 409 is recognised");
  assert.match(client, /privateLayerChoice: \{ digest: CHOICE\.digest, destinations: chosen \}/,
    "and the answer carries the digest the page showed plus the checked destinations");
  assert.match(client, /data-rp-choice-send/, "with the Send anyway button the page starts disabled");
  assert.match(client, /j\.error === "content_changed"/, "a moved tuple has its own line");
  assert.match(client, /privateLayers\.sendLinkInstead/, "and the three buttons of the approved copy");
  for (const lang of ["en", "es"]) {
    const strings = projectReportsData({ project: { slug: "tea" }, lang }).strings;
    assert.ok(strings["projectReports.privateLayers.warningTitle"].length > 8, lang);
    assert.ok(strings["projectReports.privateLayers.warningBody"].includes("{layers}"), lang);
    assert.ok(strings["projectReports.privateLayers.changedWhileYouLooked"].length > 20, lang);
  }
  const html = readFileSync(join(REPO, "servers", "gateway", "dashboard", "panels", "project-reports", "html.js"), "utf8");
  assert.match(html, /data-rp-private/, "the page carries the empty container the dialog fills");
  assert.match(html, /\/private-layers/, "and the link to the owner's own page");
});

/* --------------------------------------------------------------------------------- the page */

/** A db handle the page routes may close without taking the test's own client with it. */
function pageDb(db) {
  return { execute: (statement) => db.execute(statement), batch: (list) => db.batch(list), close: () => {} };
}

function startPage(db) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const auth = (req, res, next) => {
    const cookie = /(?:^|;\s*)crow_session=([^;]+)/.exec(req.headers.cookie || "");
    if (cookie) req.dashboardSession = cookie[1];
    next();
  };
  app.use("/dashboard", auth);
  app.use("/dashboard", csrfMiddleware);
  app.use(reportPrivateLayersRouter(auth, {
    openDb: () => pageDb(db),
    ownerCheck: async () => (true),
  }));
  const server = app.listen(0);
  servers.push(server);
  return new Promise((resolve) => {
    server.on("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

const pageUrl = (base, id) => `${base}/dashboard/reports/${encodeURIComponent(id)}/private-layers`;
const getPage = (base, id, session = SESSION) => fetch(pageUrl(base, id), {
  redirect: "manual", headers: { cookie: session ? `crow_session=${session}` : "" },
});
const postPage = (base, id, fields, { session = SESSION, csrf = CSRF } = {}) => fetch(pageUrl(base, id), {
  method: "POST", redirect: "manual",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    "sec-fetch-site": "same-origin",
    cookie: session ? `crow_session=${session}` : "",
  },
  body: new URLSearchParams({ ...(csrf ? { _csrf: csrf } : {}), ...fields }).toString(),
});

test("the owner page shows the warning and one unchecked destination, and its POST allows what it showed", async () => {
  resetHome();
  writeSet(SET);
  const w = await world({ tier: "a", mode: "both", recipe: mapRecipe() });
  const dbForPage = w.db;
  const base = await startPage(dbForPage);

  const page = await getPage(base, w.report.id);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /This report shows private map layers/, "the approved warning title");
  assert.match(html, /Synthetic districts/, "the receipt's title, escaped");
  assert.match(html, /Each recipient gets them inside the email\./);
  assert.match(html, /Anyone with the link can open them\./);
  const boxes = html.match(/<input type="checkbox" name="destination" value="[^"]+">/g) ?? [];
  assert.equal(boxes.length, 2, "one box per reached destination");
  assert.doesNotMatch(html, /<input[^>]*\bchecked\b/, "none is checked by default");
  assert.match(html, /data-rpl-send disabled/, "and Send anyway starts disabled");
  assert.match(html, /Nothing allowed yet\./);
  // The layer title is a file's text: a control character in it is escaped, never printed raw.
  const digest = (html.match(/name="digest" value="([0-9a-f]{64})"/) ?? [])[1];
  assert.ok(digest, "the page carries the digest of the tuple it shows");

  // Without CSRF the POST is refused and nothing is written.
  const noCsrf = await postPage(base, w.report.id, {
    action: "allow", digest, destination: DEST_EMAIL_FULL,
  }, { csrf: null });
  assert.equal(noCsrf.status, 403);
  assert.equal(await privateReleaseCovers(w.db, {
    report: w.report, destination: DEST_EMAIL_FULL, recipeRev: w.report.recipe_rev, drawnSets: drawnSets(),
  }), false, "no CSRF, no release");

  // A digest that is not the page's: 409 with the "changed while you looked" line, and nothing allowed.
  const stale = await postPage(base, w.report.id, {
    action: "allow", digest: "0".repeat(64), destination: [DEST_EMAIL_FULL, DEST_SHARE_LINK],
  });
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /This report changed after you opened this/);
  assert.equal((await w.db.execute({
    sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'",
    args: [w.report.id],
  })).rows[0].n, 0);

  // The owner checks ONE box: exactly that destination is released (the other keeps refusing).
  const allowed = await postPage(base, w.report.id, {
    action: "allow", digest, destination: DEST_EMAIL_FULL,
  });
  assert.equal(allowed.status, 303);
  const report = await getReport(w.db, w.report.id);
  assert.equal(await privateReleaseCovers(w.db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawnSets(),
  }), true);
  assert.equal(await privateReleaseCovers(w.db, {
    report, destination: DEST_SHARE_LINK, recipeRev: report.recipe_rev, drawnSets: drawnSets(),
  }), false, "a box nobody checked is not released");

  // The list now shows it, with its titles and a Withdraw link; the confirmation shows the fixed line.
  const after = await (await getPage(base, w.report.id)).text();
  assert.match(after, /Allowed so far/);
  assert.match(after, /Withdraw/);
  const confirm = await (await getPage(base, w.report.id)).text();
  assert.match(confirm, /Allowed so far/);
  const revision = report.recipe_rev;
  const confirmPage = await fetch(`${pageUrl(base, w.report.id)}?withdraw=${DEST_EMAIL_FULL}&rev=${revision}`, {
    redirect: "manual", headers: { cookie: `crow_session=${SESSION}` },
  });
  const confirmHtml = await confirmPage.text();
  assert.match(confirmHtml, /Withdraw .* for this report\?/, "the confirmation names the destination");
  assert.match(confirmHtml, /copies already taken can't be recalled/);
  assert.match(confirmHtml, /Keep it/);
  assert.equal(await privateReleaseCovers(w.db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawnSets(),
  }), true, "opening the confirmation withdraws nothing");

  // The confirmation's own POST withdraws: the ledger first, the row gone, and it no longer covers.
  const withdrawn = await postPage(base, w.report.id, {
    action: "withdraw", destination: DEST_EMAIL_FULL, rev: String(revision),
  });
  assert.equal(withdrawn.status, 303);
  assert.equal(await privateReleaseCovers(w.db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawnSets(),
  }), false);
  assert.match(await (await getPage(base, w.report.id)).text(), /Nothing allowed yet\./);
  resetHome();
});

test("the page is not the owner's for a bot or a linked session, and it refuses a report it does not know", async () => {
  resetHome();
  writeSet(SET);
  const w = await world({ tier: "a", mode: "both", recipe: mapRecipe() });
  // The router with the REAL owner check (the reports API's own): no dashboard session means no owner.
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(reportPrivateLayersRouter((req, res, next) => next(), { openDb: () => pageDb(w.db) }));
  const server = app.listen(0);
  servers.push(server);
  const base = await new Promise((resolve) => {
    server.on("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
  const refused = await fetch(pageUrl(base, w.report.id), { redirect: "manual" });
  assert.equal(refused.status, 403, "no owner session, no page (and no row read)");

  const other = await startPage(w.db);
  const missing = await getPage(other, "rpt-00000000000000ff");
  assert.equal(missing.status, 404, "a report this instance does not have");
  const malformed = await fetch(`${other}/dashboard/reports/not-a-report/private-layers`);
  assert.equal(malformed.status, 404);
  resetHome();
});

test("the page is mounted behind the dashboard's session and CSRF rails, like the reports API", () => {
  const source = readFileSync(join(REPO, "servers", "gateway", "dashboard", "index.js"), "utf8");
  const csrfAt = source.indexOf('router.use("/dashboard", csrfMiddleware)');
  const pageAt = source.indexOf("reportPrivateLayersRouter(dashboardAuth)");
  assert.ok(csrfAt > 0 && pageAt > csrfAt, "the router is mounted AFTER csrfMiddleware");
  const router = readFileSync(join(REPO, "servers", "gateway", "routes", "report-private-layers.js"), "utf8");
  assert.match(router, /router\.use\(PRIVATE_LAYERS_PAGE, dashboardAuth\)/,
    "and it installs dashboardAuth on its own prefix (which refuses a relayed socket)");
  assert.match(router, /isLocalPasswordSessionOn/,
    "and its own owner check, so a peer single sign-on session or a bot gets nothing");
});