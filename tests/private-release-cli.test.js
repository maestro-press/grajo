// The owner CLI for a private map layer release: `list`, `allow` (which needs `--confirm`) and `withdraw`.
//
// Harness: a real init-db'd scratch crow.db, a scratch CROW_HOME (the ledger) and CROW_DATA_DIR (the
// receipts). The CLI is driven through its `main({argv, env, uid, stdout, stderr})` seam, exactly as
// scripts/cli/reports-private.mjs is, so nothing here needs a shell.
//
// What this file pins:
//   - `allow` without `--confirm` prints the layer titles it is about to permit and writes nothing;
//   - `allow --confirm` writes the release for the report's own head revision, at the destination named;
//   - `withdraw` prints the approved sentence that says what stops and what cannot be recalled;
//   - `list` shows the live and withdrawn keys;
//   - a run as another user is refused, and a private-reports-only project is refused;
//   - a revision the report does not draw the set at is refused, and nothing is written.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "private-release-cli-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
process.env.CROW_DB_PATH = join(root, "master", "crow.db");
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });
chmodSync(join(process.env.CROW_HOME, "secrets"), 0o700);
mkdirSync(join(root, "master"), { recursive: true });
mkdirSync(join(root, "instances"), { recursive: true });
const REPO = new URL("..", import.meta.url).pathname;
const MASTER = join(root, "master", "crow.db");
const HOME = process.env.CROW_HOME;
const SET = "districts";

execFileSync(process.execPath, ["scripts/init-db.js"], {
  env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
  stdio: "pipe",
  cwd: REPO,
});
copyFileSync(MASTER, process.env.CROW_DB_PATH);

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { createReport, getReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { PRIVATE_RELEASE_LEDGER_FILE, privateReleaseCovers } = await import(
  "../servers/gateway/reports/private-release.js");
const cli = await import("../scripts/cli/report-private-release.mjs");

const PROJECT = 7;
const open = [];
let db;
let reportId;
let reportRev;

after(() => {
  for (const client of open) { try { client.close(); } catch { /* closed */ } }
  rmSync(root, { recursive: true, force: true });
});

before(async () => {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SET}.provenance.json`), JSON.stringify({
    id: SET,
    title: "Synthetic districts",
    source: "Synthetic squares",
    licence: "unverified",
    retrieved: "2026-12-07",
    joinKey: "region_id",
    features: 1,
    audience: "private",
  }), "utf8");
  writeFileSync(join(dir, `${SET}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");

  db = createDbClient(process.env.CROW_DB_PATH);
  open.push(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  const saved = await saveRecipe(db, {
    reportId: draft.id,
    authorKind: "owner",
    recipe: {
      blocks: [{
        id: "m1",
        type: "layered_map",
        settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
      }],
    },
  });
  reportId = draft.id;
  reportRev = saved.rev;
});

/** Run the CLI with a captured stdout/stderr. */
async function run(argv, { uid = null } = {}) {
  let out = "";
  let err = "";
  const code = await cli.main({
    argv,
    env: process.env,
    uid,
    stdout: { write: (chunk) => { out += chunk; return true; } },
    stderr: { write: (chunk) => { err += chunk; return true; } },
  });
  return { code, out, err };
}

const covers = async (destination) => privateReleaseCovers(db, {
  report: await getReport(db, reportId),
  destination,
  recipeRev: reportRev,
  drawnSets: [{ id: SET, digest: (await import("../servers/gateway/reports/private-layers.js"))
    .boundarySetReceipt(boundaryDirFor(PROJECT), SET).digest }],
});

test("allow refuses without --confirm, prints the layer titles, and writes nothing", async () => {
  const before = await run(["list", reportId]);
  assert.equal(before.code, 0);
  assert.match(before.out, /Nothing allowed yet\./);

  const asked = await run(["allow", reportId, "email_full", String(reportRev)]);
  assert.equal(asked.code, 1);
  assert.match(asked.err, /Synthetic districts/, "the titles the owner is about to permit");
  assert.match(asked.err, /full email/, "the approved short destination name");
  const digest = /--confirm ([0-9a-f]{64})/.exec(asked.err)?.[1];
  assert.ok(digest, "the first run prints the digest of exactly what it would allow");
  assert.equal(await covers("email_full"), false, "nothing was written");

  const stale = await run(["allow", reportId, "email_full", String(reportRev), "--confirm", "0".repeat(64)]);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /This report changed after you opened this, so nothing was allowed\. Look again and choose\./);
  assert.equal(await covers("email_full"), false, "a stale digest writes nothing");

  const written = await run(["allow", reportId, "email_full", String(reportRev), "--confirm", digest]);
  assert.equal(written.code, 0, written.err);
  assert.match(written.out, new RegExp(`allowed full email for ${reportId} revision ${reportRev}: Synthetic districts`));
  assert.equal(await covers("email_full"), true);
  assert.equal(await covers("share_link"), false, "one destination at a time");
});

test("list shows the live key; withdraw prints what stops and what cannot be recalled", async () => {
  const listed = await run(["list", reportId]);
  assert.equal(listed.code, 0);
  assert.match(listed.out, /^full email  in force  Revision 1/m);
  assert.match(listed.out, /Synthetic districts/);

  const withdrawn = await run(["withdraw", reportId, "email_full", String(reportRev)]);
  assert.equal(withdrawn.code, 0, withdrawn.err);
  assert.match(withdrawn.out,
    new RegExp(`withdrew full email for ${reportId}\\. New sends, links and reads stop now; mail already sent and copies already taken can't be recalled\\.`));
  assert.equal(await covers("email_full"), false);

  const after = await run(["list", reportId]);
  assert.match(after.out, /^full email  not in force/m);
});

test("another user, a private-only project and a revision with no such layer are refused", async () => {
  const wrongUser = await run(["allow", reportId, "email_full", String(reportRev), "--confirm", "0".repeat(64)], { uid: 1 });
  assert.equal(wrongUser.code, 1);
  assert.match(wrongUser.err, /refusing: run this as the owner/);

  const badRevision = await run(["allow", reportId, "email_full", "99"]);
  assert.equal(badRevision.code, 1);
  assert.match(badRevision.err, /not 99/);

  writeFileSync(reportsPrivatePath(HOME), JSON.stringify({
    projects: [{ id: PROJECT, uuid: "a".repeat(32), slug: "weekly-listings" }],
  }), { mode: 0o600 });
  const refused = await run(["allow", reportId, "email_full", String(reportRev), "--confirm", "0".repeat(64)]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /This project is private-only, so its reports can't leave Crow\./);
  unlinkSync(reportsPrivatePath(HOME));
  assert.equal(await covers("email_full"), false, "and nothing was written");

  // An unknown destination and a bad flag are usage errors, not writes.
  assert.equal((await run(["allow", reportId, "nonsense", String(reportRev), "--confirm", "0".repeat(64)])).code, 1);
  assert.equal((await run(["allow", reportId, "email_full", String(reportRev), "--yes"])).code, 1);
  assert.equal((await run(["allow", reportId, "email_full", String(reportRev), "--confirm"])).code, 1);
  assert.equal((await run(["nonsense", reportId])).code, 1);
});

test("an unreadable ledger is refused, never written over", async () => {
  writeFileSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE), "not json", { mode: 0o600 });
  const listed = await run(["list", reportId]);
  assert.equal(listed.code, 1, listed.out);
  assert.match(listed.err, /The list of allowed private layers can't be read, so nothing was allowed\./);
  const allowed = await run(["allow", reportId, "email_full", String(reportRev), "--confirm", "0".repeat(64)]);
  assert.equal(allowed.code, 1);
  assert.match(allowed.err, /The list of allowed private layers can't be read, so nothing was allowed\./);
  unlinkSync(join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE));
});