// A run that drew a PRIVATE boundary layer can never reach a public reader.
//
// Harness: a real init-db'd scratch crow.db copied per test (the shape tests/reports-private-only.test.js
// uses), the artifacts bundle's own tables for a version hold, real recipient seals through the approvals
// module, and runs/versions/sends written by hand so a test says exactly which version a token opens. Nothing
// sends anything and nothing starts a server.
//
// What this file pins:
//   - the mail seal carries `privateLayers` when it is true and NOTHING when it is not, so every record
//     sealed before the field existed verifies exactly as it did (and a bot that adds the key to a stored
//     record breaks its MAC);
//   - `mintLinkToken` mints no token for such a run, `resolveLinkToken` answers a token minted before the
//     seal said so as `unknown`, and the public door answers 404 for view AND comment on its own;
//   - delivery refuses a recipient whose tier would mint a public link, with its own reason and notice,
//     while a tier `c` recipient (the owner's own dashboard) is still mailed;
//   - `deliverPending` settles such a row `refused` / `private_layer`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "boundary-set-private-links-"));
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
const { canonicalJson } = await import("../servers/gateway/reports/recipe-hash.js");
const { macToken } = await import("../servers/shared/token-mac.js");
const {
  mailSealKey, readSealedRun, sealRunMail, verifyRunMail,
} = await import("../servers/gateway/reports/mail-seal.js");
const { mintLinkToken, resolveLinkToken } = await import("../servers/gateway/reports/links.js");
const { createDoorHandler } = await import("../servers/gateway/reports/public-door.js");
const { deliver, deliverPending } = await import("../servers/gateway/reports/delivery.js");
const {
  approveRecipient, liveSetFor, proposeRecipient,
} = await import("../servers/gateway/reports/approvals.js");
const { approvalSeal, newApprovalNonce } = await import("../servers/gateway/reports/seal.js");
const { sealRunFromRows, setOwnerPublicOrigin, tapPendingRows } = await import("./helpers/report-mail-seal.mjs");
const {
  createReport, getReport, saveRecipe, updateReportColumns,
} = await import("../servers/gateway/reports/store.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { boundarySetReceipt } = await import("../servers/gateway/reports/private-layers.js");
const { writeRelease } = await import("../servers/gateway/reports/private-release.js");

const PROJECT = 7;
const BASE = "https://crow.example.ts.net";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const SEED = Buffer.alloc(32, 11);
const T0 = 1_700_000_000_000;
const ARTIFACT = "art-report-1";
const SEND_ID = "rsd-00000000000000a1";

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

/* --------------------------------------------------------------------------------- the harness */

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  setOwnerPublicOrigin(null);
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

async function addRun(db, { id = RUN_ID, reportId, trigger = "manual", recipeRev = 1 } = {}) {
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, ?, 'owner', 'ok', ?, ?)`,
    args: [id, reportId, trigger, T0, recipeRev],
  });
}

async function addVersion(db, { artifactId = ARTIFACT, n = 1, reportId, runId = RUN_ID } = {}) {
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
          VALUES (?, ?, ?, ?, 'schedule', '[]', ?)`,
    args: [artifactId, n, reportId, runId, T0],
  });
}

async function addSend(db, { id = SEND_ID, runId = RUN_ID, reportId, recipientId, status = "sent" } = {}) {
  await db.execute({
    sql: `INSERT INTO report_sends
            (id, run_id, report_id, recipient_id, attempt, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    args: [id, runId, reportId, recipientId, status, T0, T0],
  });
}

/** Seal one report live over the values its row holds now (`links.js` refuses a report that is not live). */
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

/**
 * One live report with an approved recipient, a finished run with the version it wrote and the send row its
 * mail went out in, and that run SEALED — with `privateLayers: true` when the test asks for it.
 */
async function world({ tier = "b", privateLayers = false, sendRow = true } = {}) {
  const db = await freshDb();
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  const report = await goLive(db, await getReport(db, draft.id));
  const recipient = await approvedRecipient(db, report.id, { tier });
  await addRun(db, { reportId: report.id });
  await addVersion(db, { reportId: report.id });
  if (sendRow) await addSend(db, { reportId: report.id, recipientId: recipient.id });
  await sealRunFromRows(db, RUN_ID, { now: T0, overrides: privateLayers ? { privateLayers: true } : {} });
  return { db, report, recipient };
}

/**
 * One boundary set in this project's folder, with a receipt the release machinery can read. A `private` one
 * is what the surfaces below refuse unless the owner released it.
 */
function writeBoundarySet(id, { audience = "private" } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.provenance.json`), JSON.stringify({
    id,
    title: "Synthetic districts",
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: 1,
    ...(audience ? { audience } : {}),
  }), "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

/** The owner's release for one run's drawn set, at the run's own recipe revision. */
async function releaseSet(db, report, destination, id) {
  const receipt = boundarySetReceipt(boundaryDirFor(PROJECT), id);
  assert.ok(receipt && receipt.digest, `a receipt is there for ${id}`);
  return writeRelease(db, {
    report,
    destination,
    recipeRev: report.recipe_rev,
    setIds: [id],
    setDigests: [{ id, digest: receipt.digest }],
    actor: OWNER,
    now: T0,
  });
}
async function storedSeal(db, reportId, runId = RUN_ID) {
  const { rows } = await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [reportId, mailSealKey(runId)],
  });
  return rows[0] ? JSON.parse(rows[0].value_json) : null;
}

/* ------------------------------------------------------------------------------- the seal */

test("the seal carries privateLayers only when it is true, so an older record verifies unchanged", async () => {
  const db = await freshDb();
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  await addRun(db, { reportId: draft.id });

  // A run that drew nothing private: the record has NO such key, which is exactly what every earlier record
  // looks like, so its canonical text and MAC are the ones they always were.
  assert.equal(await sealRunFromRows(db, RUN_ID, { now: T0 }), true);
  const ordinary = await storedSeal(db, draft.id);
  assert.equal(Object.hasOwn(ordinary, "privateLayers"), false, "the key is written only when true");
  const verified = await verifyRunMail(db, { reportId: draft.id, runId: RUN_ID, matchRun: false });
  assert.equal(verified.ok, true);
  assert.equal(verified.privateLayers, false);

  // A run that drew one says so, and the answer comes back through `verifyRunMail`.
  assert.equal(await sealRunFromRows(db, RUN_ID, { now: T0, overrides: { privateLayers: true } }), true);
  const sealed = await storedSeal(db, draft.id);
  assert.equal(sealed.privateLayers, true);
  const marked = await verifyRunMail(db, { reportId: draft.id, runId: RUN_ID, matchRun: false });
  assert.equal(marked.ok, true);
  assert.equal(marked.privateLayers, true);

  // A bot that writes the key onto a record whose MAC never covered it breaks the seal.
  const forged = { ...ordinary, privateLayers: true };
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify(forged), draft.id, mailSealKey(RUN_ID)],
  });
  assert.equal((await readSealedRun(db, { reportId: draft.id, runId: RUN_ID })).ok, false);

  // And a record whose MAC DOES cover the key, but without it, is refused for a run that says yes: the same
  // test the other way round — a stored `privateLayers: false` is not a value this seal has.
  const noKey = { ...sealed };
  delete noKey.privateLayers;
  delete noKey.mac;
  const stale = { ...noKey, mac: macToken("report:mail", canonicalJson(noKey)) };
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify(stale), draft.id, mailSealKey(RUN_ID)],
  });
  const cleared = await readSealedRun(db, { reportId: draft.id, runId: RUN_ID });
  assert.equal(cleared.ok, true, "the MAC verifies (nothing was altered under it)");
  assert.equal(cleared.fields.privateLayers, undefined, "and the record simply carries no flag");
});

/* ------------------------------------------------- the boundary sets the run actually drew */

test("the seal carries the boundary sets a run drew, only when it drew any", async () => {
  const db = await freshDb();
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: "bot-1", title: "Weekly listings" });
  await addRun(db, { reportId: draft.id });

  // A run that drew no map at all seals NO key: every record written before this key existed looks exactly
  // like this, so its canonical text — and its MAC — are the ones they always were.
  assert.equal(await sealRunFromRows(db, RUN_ID, { now: T0 }), true);
  const ordinary = await storedSeal(db, draft.id);
  assert.equal(Object.hasOwn(ordinary, "boundarySets"), false, "the key is written only when a set was drawn");
  const older = await verifyRunMail(db, { reportId: draft.id, runId: RUN_ID, matchRun: false });
  assert.equal(older.ok, true, "an older record verifies exactly as it did");
  assert.deepEqual(older.boundarySets, [], "and it lists no sets");

  // A run that drew any set seals them: SORTED and deduplicated, whatever order its blocks answered in.
  assert.equal(await sealRunFromRows(db, RUN_ID, {
    now: T0, overrides: { boundarySets: ["zips", "districts", "zips"] },
  }), true);
  const sealed = await storedSeal(db, draft.id);
  assert.deepEqual(sealed.boundarySets, ["districts", "zips"]);
  const verified = await verifyRunMail(db, { reportId: draft.id, runId: RUN_ID, matchRun: false });
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.boundarySets, ["districts", "zips"], "the reader hands the list back");
  assert.deepEqual(
    (await readSealedRun(db, { reportId: draft.id, runId: RUN_ID })).fields.boundarySets,
    ["districts", "zips"],
    "the MAC-only read hands it back too",
  );

  // A bot that STRIPS the key breaks the MAC: the list is inside it.
  const stripped = { ...sealed };
  delete stripped.boundarySets;
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify(stripped), draft.id, mailSealKey(RUN_ID)],
  });
  assert.equal((await readSealedRun(db, { reportId: draft.id, runId: RUN_ID })).ok, false,
    "a record whose list was taken off it no longer verifies");

  // ... and an EMPTY list is not a value this seal has either (`fieldsOf` drops it), so a record carrying one
  // is refused rather than read as "drew nothing".
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify({ ...sealed, boundarySets: [] }), draft.id, mailSealKey(RUN_ID)],
  });
  assert.equal((await readSealedRun(db, { reportId: draft.id, runId: RUN_ID })).ok, false);
});

/* ------------------------------------------------------------------- the public link */
test("no public token is minted for a private-layer run, and no row is written", async () => {
  const w = await world({ tier: "b", privateLayers: true });
  setOwnerPublicOrigin("https://reports.example.com");
  const minted = await mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  });
  assert.equal(minted, null);
  const rows = (await w.db.execute({ sql: "SELECT COUNT(*) AS n FROM report_link_tokens", args: [] })).rows;
  assert.equal(Number(rows[0].n), 0);
});

test("a link minted before the run's seal said so stops opening, as a missing token", async () => {
  const w = await world({ tier: "b", privateLayers: false });
  setOwnerPublicOrigin("https://reports.example.com");
  const minted = await mintLinkToken(w.db, linksDeps(), {
    report: w.report, recipient: w.recipient, run: { id: RUN_ID }, sendId: SEND_ID,
  });
  assert.ok(minted && minted.token);
  assert.equal((await resolveLinkToken(w.db, linksDeps(), minted.token)).status, "ok");

  // The run is re-sealed (a re-run of the same rows) with the private flag.
  await sealRunFromRows(w.db, RUN_ID, { now: T0, overrides: { privateLayers: true } });
  assert.deepEqual(await resolveLinkToken(w.db, linksDeps(), minted.token), { status: "unknown" });
});

test("the public door answers 404 on its own, for the view and for a comment", async () => {
  const w = await world({ tier: "b", privateLayers: true });
  const resolve = async () => ({
    status: "ok",
    token: { id: "t", reportId: w.report.id, runId: RUN_ID, scope: "comment", artifactId: ARTIFACT, versionN: 1 },
    report: w.report,
    recipient: w.recipient,
  });
  const handle = createDoorHandler(w.db, { ...linksDeps(), resolveLinkToken: resolve });
  const tok = randomBytes(32).toString("base64url");
  assert.equal((await handle({ op: "view", token: tok })).status, 404);
  assert.equal((await handle({ op: "comment", token: tok, formNonce: "x", text: "hi" })).status, 404);
});

/* ------------------------------------------------------------------------------ delivery */

test("delivery refuses a public tier on a private-layer run, with its own notice and no send row", async () => {
  const w = await world({ tier: "b", privateLayers: true, sendRow: false });
  setOwnerPublicOrigin("https://reports.example.com");
  const calls = [];
  const notes = [];
  const counts = await deliver(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
  }), {
    report: { ...w.report, delivery_mode: "email_link", comment_tier_default: "b" },
    run: { id: RUN_ID, reportId: w.report.id, trigger: "schedule", status: "ok", late: 0 },
    live: null,
    status: "ok",
    artifactVersion: null,
    result: { items: [], document: { markdown: "# Report" }, allowedLinks: [], privateLayers: true },
  });
  assert.equal(calls.length, 0, "nothing was mailed");
  assert.equal(counts.sent, 0);
  assert.equal(counts.skipped, 1);
  const note = notes.find((entry) => entry.metadata && entry.metadata.reason === "private_layer");
  assert.ok(note, JSON.stringify(notes));
  assert.match(note.body, /private map layer/);
  // Nothing was claimed either: a refused recipient leaves no row behind.
  const rows = (await w.db.execute({ sql: "SELECT COUNT(*) AS n FROM report_sends", args: [] })).rows;
  assert.equal(Number(rows[0].n), 0);
  setOwnerPublicOrigin(null);
});

test("a tier c recipient gets the full report only once the owner released the email", async () => {
  // CHANGED from "a tier c recipient is still mailed": the mail body CARRIES the private layer, so it reaches
  // the `email_full` destination whatever the tier is, and under the release model that destination needs the
  // owner's own yes. The old rule read the tier alone, which let a private layer leave Crow in a mail nobody
  // had allowed.
  writeBoundarySet("districts");
  const w = await world({ tier: "c", privateLayers: true, sendRow: false });
  setOwnerPublicOrigin("https://reports.example.com");
  const payload = () => ({
    report: { ...w.report, delivery_mode: "email_full", comment_tier_default: "c" },
    run: { id: RUN_ID, reportId: w.report.id, trigger: "schedule", status: "ok", late: 0 },
    live: null,
    status: "ok",
    artifactVersion: null,
    result: { items: [], document: { markdown: "# Report" }, allowedLinks: [], privateLayers: true },
  });
  // The run seals the set it drew, so a release has something to name.
  await sealRunFromRows(w.db, RUN_ID, {
    now: T0, overrides: { recipeRev: w.report.recipe_rev, privateLayers: true, boundarySets: ["districts"] },
  });

  // No release: nothing is mailed, and the owner is told once, with the report id only.
  const calls = [];
  const notes = [];
  const counts = await deliver(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async (_db, note) => { notes.push(note); },
  }), payload());
  assert.equal(calls.length, 0, "the email carries the private layer, so it needs the owner's release");
  assert.equal(counts.sent, 0);
  assert.equal(counts.skipped, 1);
  const note = notes.find((entry) => entry.metadata && entry.metadata.reason === "private_layer");
  assert.ok(note, JSON.stringify(notes));
  assert.deepEqual(Object.keys(note.metadata).sort(), ["reason", "reportId"],
    "the notice carries the report and nothing an allow action could use");
  assert.match(note.body, /private map layers/);

  // The owner's release for `email_full` at this run's revision: the mail goes.
  await releaseSet(w.db, w.report, "email_full", "districts");
  const second = await deliver(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async () => null,
  }), payload());
  assert.equal(calls.length, 1, "the owner allowed the email destination");
  assert.equal(second.sent, 1);
  setOwnerPublicOrigin(null);
});

test("deliverPending settles a public-tier row refused / private_layer and mails nothing", async () => {
  const w = await world({ tier: "b", privateLayers: true, sendRow: false });
  setOwnerPublicOrigin("https://reports.example.com");
  await addSend(w.db, { reportId: w.report.id, recipientId: w.recipient.id, status: "pending" });
  await tapPendingRows(w.db, RUN_ID, { now: T0 });
  const calls = [];
  const counts = await deliverPending(w.db, deliveryDeps({
    sendMail: async (_db, _door, input) => { calls.push(input); return { status: "sent" }; },
    notify: async () => null,
  }), { reportId: w.report.id, runId: RUN_ID });
  assert.equal(calls.length, 0);
  assert.equal(counts.sent, 0);
  const rows = (await w.db.execute({ sql: "SELECT status, reason FROM report_sends WHERE id = ?", args: [SEND_ID] })).rows;
  assert.deepEqual({ ...rows[0] }, { status: "refused", reason: "private_layer" });
  setOwnerPublicOrigin(null);
});