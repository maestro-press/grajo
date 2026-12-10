// The owner's page for R2: the layers it shows come from what the run SEALED (L1), an entry whose row no
// longer verifies reads "not in force" (L4), a layer with nothing to pin gets go-live's hard refusal rather
// than a generic error (L6), and a POST that names a requester nothing verifies writes nothing.
//
// Harness: a real init-db'd scratch crow.db copied once, a scratch CROW_HOME (the ledgers) and CROW_DATA_DIR
// (the receipts), the real router behind the dashboard's own CSRF middleware. Nothing sends anything.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const root = mkdtempSync(join(tmpdir(), "private-release-owner-page-r2-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
mkdirSync(join(root, "master"), { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const BUNDLE = join(REPO, "bundles", "artifacts", "server");

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => rmSync(root, { recursive: true, force: true }));

const { createDbClient } = await import("../servers/db.js");
const { initArtifactsTables } = await import(pathToFileURL(join(BUNDLE, "init-tables.js")).href);
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { createReport, saveRecipe, updateReportColumns } = await import("../servers/gateway/reports/store.js");
const { boundarySetReceipt } = await import("../servers/gateway/reports/private-layers.js");
const { sealRunMail } = await import("../servers/gateway/reports/mail-seal.js");
const { DEST_BLOG, writeRelease } = await import("../servers/gateway/reports/private-release.js");
const { privateLayersNoticeText } = await import("../servers/gateway/reports/private-layer-notices.js");
const { csrfMiddleware, csrfTokenForSession } = await import("../servers/gateway/dashboard/shared/csrf.js");
const { reportPrivateLayersRouter } = await import("../servers/gateway/routes/report-private-layers.js");

const PROJECT = 7;
const ARTIFACT = "art-owner-page-1";
const RUN_ID = "rrn-0123456789abcdef";
const OWNER = Object.freeze({ kind: "owner" });
const SESSION = "owner-session-page";
const CSRF = csrfTokenForSession(SESSION);
const T0 = 1_700_000_000_000;
const open = [];
const servers = [];

after(() => {
  for (const server of servers) { try { server.close(); } catch { /* closed */ } }
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
});

let n = 0;

function writeReceipt(dirPath, id, title, audience = "private") {
  writeFileSync(join(dirPath, `${id}.provenance.json`), JSON.stringify({
    id, title, source: "Synthetic squares", licence: "unverified", retrieved: "2026-12-07",
    joinKey: "region_id", features: 1, ...(audience ? { audience } : {}),
  }), "utf8");
  writeFileSync(join(dirPath, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

/**
 * A report whose HEAD revision draws `subdivisions`, and a sealed run that drew `districts`: both private, so
 * the page must show the SEALED one (L1).
 */
async function freshWorld() {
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
  const dirPath = boundaryDirFor(PROJECT);
  mkdirSync(dirPath, { recursive: true });
  writeReceipt(dirPath, "subdivisions", "Synthetic subdivisions");
  writeReceipt(dirPath, "districts", "Synthetic districts");

  const report = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  const saved = await saveRecipe(db, {
    reportId: report.id,
    authorKind: "owner",
    recipe: {
      blocks: [{
        id: "m1", type: "layered_map",
        settings: { title: "Search area", layers: [{ boundarySet: "subdivisions", style: "outline", label: "subdivisions" }] },
      }],
    },
  });
  await updateReportColumns(db, report.id, { delivery_mode: "email_link", comment_tier_default: "a" });
  const fresh = { ...report, recipe_rev: saved.rev, delivery_mode: "email_link", comment_tier_default: "a" };
  await db.execute({
    sql: `INSERT INTO report_runs (id, report_id, "trigger", requested_by, status, created_at, recipe_rev)
          VALUES (?, ?, 'schedule', 'owner', 'ok', ?, ?)`,
    args: [RUN_ID, report.id, T0, saved.rev],
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO artifacts (id, title, type) VALUES (?, 'Weekly listings', 'document')",
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO artifact_versions (artifact_id, n, state, files_json, source_json, size, content_hash, made_by)
          VALUES (?, 1, 'past', '[]', '{"markdown":"# Weekly listings"}', 0, 'abc', 'user')`,
    args: [ARTIFACT],
  });
  await db.execute({
    sql: `INSERT INTO report_versions (artifact_id, n, report_id, run_id, "trigger", allowed_links_json, created_at)
          VALUES (?, 1, ?, ?, 'schedule', '[]', ?)`,
    args: [ARTIFACT, report.id, RUN_ID, T0],
  });
  assert.equal(await sealRunMail(db, {
    reportId: report.id, runId: RUN_ID, trigger: "schedule", requestedBy: "owner",
    title: "Weekly listings", projectId: PROJECT, deliveryMode: "email_link", commentTierDefault: "a",
    status: "ok", artifactId: ARTIFACT, n: 1, markdown: "# Weekly listings", filesJson: "[]",
    allowedLinksJson: "[]", recipeRev: saved.rev, privateLayers: true, boundarySets: ["districts"], now: T0,
  }), true);
  return {
    db, report: fresh, rev: saved.rev, dirPath,
    drawn: [{ id: "districts", digest: boundarySetReceipt(dirPath, "districts").digest }],
  };
}

/** A db handle the page routes may close without taking the test's own client with it. */
function pageDb(db) {
  return { execute: (statement) => db.execute(statement), batch: (list) => db.batch(list), close: () => {} };
}

async function startPage(db) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const auth = (req, res, next) => {
    const cookie = /(?:^|;\s*)crow_session=([^;]+)/.exec(req.headers.cookie || "");
    if (cookie) req.dashboardSession = cookie[1];
    next();
  };
  app.use("/dashboard", auth);
  app.use("/dashboard", csrfMiddleware);
  app.use(reportPrivateLayersRouter(auth, { openDb: () => pageDb(db), ownerCheck: async () => true }));
  const server = app.listen(0);
  servers.push(server);
  return new Promise((resolve) => {
    server.on("listening", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

const pageUrl = (base, id) => `${base}/dashboard/reports/${encodeURIComponent(id)}/private-layers`;
const getPage = (base, id) => fetch(pageUrl(base, id), {
  redirect: "manual", headers: { cookie: `crow_session=${SESSION}` },
});
const postPage = (base, id, fields) => fetch(pageUrl(base, id), {
  method: "POST", redirect: "manual",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    "sec-fetch-site": "same-origin",
    cookie: `crow_session=${SESSION}`,
  },
  body: new URLSearchParams({ _csrf: CSRF, ...fields }).toString(),
});

test("L1: the page shows the layers the run SEALED, not the ones today's recipe draws", async () => {
  const w = await freshWorld();
  const base = await startPage(w.db);
  const html = await (await getPage(base, w.report.id)).text();
  assert.match(html, /Synthetic districts/, "the SEALED set's title");
  assert.ok(!html.includes("Synthetic subdivisions"), "never the set the head revision draws but the run did not");
  // The sealed tuple's digest is what the form carries, so the POST cannot release the other set.
  assert.match(html, /name="digest" value="[0-9a-f]{64}"/);
  assert.match(html, /name="run" value="rrn-0123456789abcdef"/);
});

test("L4/L6: an unverifiable entry is 'not in force', and a layer nothing can pin gets the hard refusal", async () => {
  const w = await freshWorld();
  await writeRelease(w.db, {
    report: w.report, destination: DEST_BLOG, recipeRev: w.rev, setIds: ["districts"], setDigests: w.drawn, actor: OWNER,
  });
  // L4: the ledger entry is live but its row is gone: the page says so, with the CLI's own words.
  await w.db.execute({
    sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?",
    args: [w.report.id, `private_release:${DEST_BLOG}:${w.rev}`],
  });
  const base = await startPage(w.db);
  const listed = await (await getPage(base, w.report.id)).text();
  assert.match(listed, /not in force/);
  assert.ok(!/in force(?![a-z])/.test(listed.replace(/not in force/g, "")), "and not claimed as in force");

  // L6: a receipt that cannot be read leaves the layer unpinnable — go-live's hard refusal, never a 500 and
  // never a checkbox that would seal nothing.
  writeFileSync(join(w.dirPath, "districts.provenance.json"), "not json", "utf8");
  const hard = await getPage(base, w.report.id);
  assert.equal(hard.status, 200);
  const html = await hard.text();
  assert.match(html, /Nothing was allowed: a private layer this report draws has no readable record, so there is nothing to pin\./);
  assert.ok(!html.includes('name="destination"'), "no checkbox is offered for a layer with nothing to pin");
});

test("the notice a page's question turns into is the approved sentence, and a POST names only a verified requester", async () => {
  const w = await freshWorld();
  const base = await startPage(w.db);
  // An unverified session id: no grant exists in this home, so the page would never render an Allow for it,
  // and a hand-made POST naming it writes NOTHING (409 content_changed) rather than sealing a release.
  const digest = "0".repeat(64);
  const posted = await postPage(base, w.report.id, {
    action: "allow-ask", destination: "grant:sg_abcdefghijklmnopqrstuv", run: RUN_ID, digest,
  });
  assert.equal(posted.status, 409);
  const rows = await w.db.execute({
    sql: "SELECT COUNT(*) AS n FROM report_state WHERE key LIKE 'private_release:%'", args: [],
  });
  assert.equal(Number(rows.rows[0].n), 0, "nothing was sealed");
  assert.match(privateLayersNoticeText({
    title: "Weekly listings", layers: ["Synthetic districts"], destinations: [DEST_BLOG], lang: "en",
  }), /that you haven't allowed for the blog, so nothing went there\. Open it to choose\./);
});

test("L2: the go-live dialog says string C while any listed place is unticked", async () => {
  const { readFileSync } = await import("node:fs");
  const client = readFileSync(join(REPO, "servers", "gateway", "dashboard", "panels", "project-reports", "client.js"), "utf8");
  assert.match(client, /projectReports\.privateLayers\.notAllTicked/,
    "the dialog carries the approved line");
  assert.match(client, /data-rp-choice-note/, "and a place to show it");
  assert.match(client, /note\.hidden = boxes\.length === 0 \|\| checkedDestinations\(\)\.length === boxes\.length/,
    "hidden only when every listed place is ticked");
});