// The private map layer RELEASE store: the seal, the host ledger, and the one judgement every surface asks.
//
// Harness: a real init-db'd scratch crow.db copied per test, a scratch CROW_HOME (the ledger lives in its
// `secrets/`) and a scratch CROW_DATA_DIR (the receipts live under the project's `boundaries/`). Nothing
// starts a server and nothing sends anything.
//
// What this file pins:
//   - a release covers only while its MAC verifies at the generation the host ledger holds LIVE, with the
//     ledger's own set ids and digests a superset of what was drawn;
//   - a set that turns private later, a receipt replaced under a set, and a set with no receipt at all are
//     never covered;
//   - withdraw goes to the ledger first, and a row restored from an older copy of crow.db (or re-inserted by
//     hand) is refused;
//   - a missing ledger covers nothing, and a corrupt one refuses both the judgement and every write;
//   - a private-reports-only project is never covered and never written, and only the owner writes anything.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "private-release-store-"));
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

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { createReport, getReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const {
  DEST_EMAIL_FULL, DEST_SHARE_LINK, PRIVATE_RELEASE_LEDGER_FILE, releaseStateKey,
  listReleases, privateReleaseCovers, withdrawRelease, writeRelease,
} = await import("../servers/gateway/reports/private-release.js");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const open = [];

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

/* ----------------------------------------------------------------------------------- the harness */

const RECEIPT = {
  title: "Synthetic districts",
  source: "Synthetic squares",
  licence: "unverified",
  retrieved: "2026-12-07",
  joinKey: "region_id",
  features: 1,
};

/** One set in the project's folder: its receipt (with the audience the caller asks for) and a body. */
function writeSet(id, audience = "private", { receiptText = null } = {}) {
  const dir = boundaryDirFor(PROJECT);
  mkdirSync(dir, { recursive: true });
  const receipt = receiptText != null
    ? receiptText
    : JSON.stringify({ id, ...RECEIPT, ...(audience ? { audience } : {}) });
  writeFileSync(join(dir, `${id}.provenance.json`), receipt, "utf8");
  writeFileSync(join(dir, `${id}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
}

/** One set's receipt digest, computed from the bytes on disk exactly as the store does. */
function digestOf(id) {
  return createHash("sha256")
    .update(readFileSync(join(boundaryDirFor(PROJECT), `${id}.provenance.json`)))
    .digest("hex");
}

let n = 0;

async function freshDb() {
  const dir = join(root, "t" + (++n));
  mkdirSync(dir);
  const crow = join(dir, "crow.db");
  copyFileSync(MASTER, crow);
  const db = createDbClient(crow);
  open.push(db);
  await db.execute({
    sql: "INSERT INTO project_spaces (id, uuid, slug, name) VALUES (?, ?, ?, ?)",
    args: [PROJECT, "a".repeat(32), "weekly-listings", "Weekly listings"],
  });
  return db;
}

/** A report at revision 1, on `email_link` at tier `b` (so both destinations are reachable when asked). */
async function reportOf(db, { mode = "email_link", tier = "b" } = {}) {
  const draft = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  await saveRecipe(db, { reportId: draft.id, recipe: { blocks: [] }, authorKind: "owner" });
  await db.execute({
    sql: "UPDATE reports SET delivery_mode = ?, comment_tier_default = ? WHERE id = ?",
    args: [mode, tier, draft.id],
  });
  return getReport(db, draft.id);
}

/** The ledger file, as the store keeps it. */
function ledgerPath() {
  return join(HOME, "secrets", PRIVATE_RELEASE_LEDGER_FILE);
}

function readLedger() {
  return JSON.parse(readFileSync(ledgerPath(), "utf8"));
}

/** Remove the ledger and forget the private-only list: each test starts from a clean host. */
function resetHome() {
  try { unlinkSync(ledgerPath()); } catch { /* nothing there */ }
  try { unlinkSync(reportsPrivatePath(HOME)); } catch { /* nothing there */ }
}

/** Allow one destination over the set the caller names. */
async function allow(db, report, destination, ids = ["districts"]) {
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

const drawn = (ids = ["districts"]) => ids.map((id) => ({ id, digest: digestOf(id) }));

/* ------------------------------------------------------------------------------ the judgement */

test("a release covers exactly the drawn sets it names, at the ledger's live generation", async () => {
  resetHome();
  writeSet("districts");
  const db = await freshDb();
  const report = await reportOf(db);
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), false, "nothing is allowed before the owner says so");

  const written = await allow(db, report, DEST_EMAIL_FULL);
  assert.equal(written.generation, 1);
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), true);
  // The other destination is its own decision.
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_SHARE_LINK, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), false, "one destination's release says nothing about another's");
  // A drawn set the release does not name is never covered (a subset rule, not an intersection).
  writeSet("zips");
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(["districts", "zips"]),
  }), false);
  // An empty drawn list is not "nothing to check": it is a judgement nobody could need.
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: [],
  }), false);
  // A revision the release does not name is its own key.
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev + 1, drawnSets: drawn(),
  }), false);
});

test("a changed receipt digest is not covered, and neither is a set that turns private later", async () => {
  resetHome();
  writeSet("districts");
  writeSet("zips", null); // an ordinary set to begin with
  const db = await freshDb();
  const report = await reportOf(db);
  await allow(db, report, DEST_EMAIL_FULL);
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), true);

  // The owner replaces the receipt under the set the release names (`boundary-set add … --replace`): same id,
  // other bytes, so the digest the owner allowed is not the digest on disk any more.
  writeSet("districts", "private", { receiptText: JSON.stringify({ id: "districts", ...RECEIPT, features: 2, audience: "private" }) });
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), false, "a receipt that moved is a new question");

  // A set that was ordinary at go-live and is private now: the drawn list grows, and the release covers one.
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev,
    drawnSets: drawn(["districts", "zips"]).map((set) => (
      set.id === "zips" ? { ...set, digest: "0".repeat(64) } : { ...set, digest: digestOf("districts") }
    )),
  }), false);
});

test("withdraw takes the ledger's word first, and a restored or replayed row is refused", async () => {
  resetHome();
  writeSet("districts");
  const db = await freshDb();
  const report = await reportOf(db);
  await allow(db, report, DEST_EMAIL_FULL);
  const covers = () => privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  });
  assert.equal(await covers(), true);

  // The signed row, saved the way a bot would save it.
  const key = releaseStateKey(DEST_EMAIL_FULL, String(report.recipe_rev));
  const saved = (await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, key],
  })).rows[0].value_json;

  const withdrawn = await withdrawRelease(db, {
    reportId: report.id, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, actor: OWNER, now: T0 + 1000,
  });
  assert.equal(withdrawn.wasLive, true);
  assert.equal(await covers(), false, "withdrawn covers nothing");
  const rows = (await db.execute({
    sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, key],
  })).rows;
  assert.equal(Number(rows[0].n), 0, "the row is deleted after the ledger said withdrawn");
  const entry = readLedger().entries[`${report.id}:${DEST_EMAIL_FULL}:${report.recipe_rev}`];
  assert.equal(entry.state, "withdrawn");
  assert.equal(entry.gen, 2, "the withdrawal counted on, so nothing can be restored into a live slot");

  // A copy of the withdrawn row put back by hand: refused, because the ledger is `withdrawn`.
  await db.execute({
    sql: "INSERT OR REPLACE INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
    args: [report.id, key, saved, T0 + 2000],
  });
  assert.equal(await covers(), false, "a re-inserted copy of a withdrawn row is refused");

  // Allow again: a NEW generation. The old signed row is now below it, so putting it back is a replay.
  await allow(db, report, DEST_EMAIL_FULL);
  assert.equal(await covers(), true);
  await db.execute({
    sql: "INSERT OR REPLACE INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
    args: [report.id, key, saved, T0 + 3000],
  });
  assert.equal(await covers(), false, "an older signed row restored over a newer release is a replay");

  // ... and a MAC that does not verify never covers anything, whatever the ledger says.
  await allow(db, report, DEST_EMAIL_FULL);
  const fresh = (await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, key],
  })).rows[0].value_json;
  const tampered = JSON.parse(fresh);
  tampered.setIds = ["zips"];
  await db.execute({
    sql: "UPDATE report_state SET value_json = ? WHERE report_id = ? AND key = ?",
    args: [JSON.stringify(tampered), report.id, key],
  });
  assert.equal(await covers(), false, "a repointed record does not verify");
});

test("a missing ledger covers nothing and a corrupt one refuses every question and every write", async () => {
  resetHome();
  writeSet("districts");
  const db = await freshDb();
  const report = await reportOf(db);
  await allow(db, report, DEST_EMAIL_FULL);
  const covers = () => privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  });
  assert.equal(await covers(), true);

  // A missing ledger is "nothing has been allowed yet" for a judgement, and a fresh one for a write.
  unlinkSync(ledgerPath());
  assert.equal(await covers(), false, "a missing ledger covers nothing");
  await allow(db, report, DEST_EMAIL_FULL);
  assert.equal(await covers(), true, "the write started the ledger again");

  // A file that exists and does not parse is refused everywhere: a judgement answers no, and a write throws.
  writeFileSync(ledgerPath(), "not json", { mode: 0o600 });
  assert.equal(await covers(), false);
  await assert.rejects(
    () => allow(db, report, DEST_EMAIL_FULL),
    (err) => err.code === "release_ledger_unusable",
    "a write never lands over a ledger nobody can read",
  );
  // And one bad ENTRY poisons the file the same way (fail closed, never partially trusted).
  writeFileSync(ledgerPath(), JSON.stringify({ v: 1, entries: { "x": { gen: 0, state: "live" } } }), { mode: 0o600 });
  assert.equal(await covers(), false);
  resetHome();
});

/* ------------------------------------------------------------------------------ the writers */

test("only the owner writes, and a private-reports-only project is never covered and never written", async () => {
  resetHome();
  writeSet("districts");
  const db = await freshDb();
  const report = await reportOf(db);

  for (const actor of [null, {}, { kind: "bot", id: "bot-1" }, { kind: "session", id: "g1" }]) {
    await assert.rejects(
      () => writeRelease(db, {
        report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev,
        setIds: ["districts"], setDigests: drawn(), actor, now: T0,
      }),
      (err) => err.code === "owner_only",
      `actor ${JSON.stringify(actor)} may not write a release`,
    );
  }
  // A bad destination, a missing revision and an empty set list are bad input, not a release.
  for (const bad of [
    { destination: "nonsense" }, { destination: DEST_EMAIL_FULL, recipeRev: 0 }, { destination: DEST_EMAIL_FULL, setDigests: [] },
  ]) {
    await assert.rejects(
      () => writeRelease(db, {
        report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev,
        setIds: ["districts"], setDigests: drawn(), actor: OWNER, now: T0, ...bad,
      }),
      (err) => err.code === "bad_input",
      JSON.stringify(bad),
    );
  }

  // The project goes on the owner's private-reports-only list: a release for it is refused, nothing is
  // written, and no judgement ever covers it.
  writeFileSync(reportsPrivatePath(HOME), JSON.stringify({ projects: [{ id: PROJECT, uuid: "a".repeat(32), slug: "weekly-listings" }] }), { mode: 0o600 });
  await assert.rejects(
    () => allow(db, report, DEST_EMAIL_FULL),
    (err) => err.code === "private_only_project",
  );
  const rows = (await db.execute({
    sql: "SELECT COUNT(*) AS n FROM report_state WHERE report_id = ? AND key LIKE 'private_release:%'", args: [report.id],
  })).rows;
  assert.equal(Number(rows[0].n), 0, "no release row was written");
  assert.equal(await privateReleaseCovers(db, {
    report, destination: DEST_EMAIL_FULL, recipeRev: report.recipe_rev, drawnSets: drawn(),
  }), false);
  resetHome();
});

test("the list shows every key with its titles, its state and whether it is in force", async () => {
  resetHome();
  writeSet("districts");
  const db = await freshDb();
  const report = await reportOf(db);
  await allow(db, report, DEST_EMAIL_FULL);
  await allow(db, report, DEST_SHARE_LINK);
  await withdrawRelease(db, {
    reportId: report.id, destination: DEST_SHARE_LINK, recipeRev: report.recipe_rev, actor: OWNER, now: T0 + 1000,
  });

  const listed = await listReleases(db, { report });
  assert.equal(listed.fault, null);
  assert.deepEqual(
    listed.entries.map((entry) => [entry.destination, entry.state, entry.verified]).sort(),
    [["email_full", "live", true], ["share_link", "withdrawn", false]].sort(),
    JSON.stringify(listed.entries),
  );
  for (const entry of listed.entries) {
    assert.equal(entry.recipeRev, report.recipe_rev);
    assert.deepEqual(entry.layers.map((layer) => layer.id), ["districts"]);
    assert.equal(entry.layers[0].title, "Synthetic districts", "the receipt's own title");
  }

  // The ledger is unreadable: the list says so rather than pretending nothing is allowed.
  writeFileSync(ledgerPath(), "not json", { mode: 0o600 });
  assert.ok((await listReleases(db, { report })).fault, "an unreadable ledger is reported");
  resetHome();
});

test("private-release.js is on the seed guard's host-only list", () => {
  const source = readFileSync(join(REPO, "tests", "bot-seed-import-guard.test.js"), "utf8");
  assert.match(source, /"servers\/gateway\/reports\/private-release\.js"/,
    "the release store holds the token-mac key, so the bot-reachable walk must stop at it");
  const guard = readFileSync(join(REPO, "servers", "gateway", "reports", "private-release.js"), "utf8");
  assert.match(guard, /from "\.\.\/\.\.\/shared\/token-mac\.js"/, "it really does import the key");
  // Nothing a bot can load imports it: the bot/session surfaces keep their own strict judgement.
  assert.equal(existsSync(join(REPO, "bundles", "artifacts", "server", "private-release.js")), false);
});