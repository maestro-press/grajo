// A private-layer release, at the destinations R2 adds: `publish`, `blog`, `bot:<id>` and `grant:<id>` — plus
// the owner's bell, which rings at most once per (report, destination, revision) per 24 h, and the asks the
// owner's page turns into a yes.
//
// Harness: a real init-db'd scratch crow.db copied once, a scratch CROW_HOME (the ledgers) and CROW_DATA_DIR
// (the receipts). Nothing sends anything and no server starts.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "private-release-destinations-"));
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
const HOME = process.env.CROW_HOME;

before(() => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: join(root, "master") },
    stdio: "pipe",
    cwd: REPO,
  });
});

after(() => rmSync(root, { recursive: true, force: true }));

const { createDbClient } = await import("../servers/db.js");
const { boundaryDirFor } = await import("../servers/shared/boundary-sets.js");
const { reportsPrivatePath } = await import("../servers/shared/reports-private-scope.js");
const { createReport, saveRecipe } = await import("../servers/gateway/reports/store.js");
const { boundarySetReceipt } = await import("../servers/gateway/reports/private-layers.js");
const {
  DEST_BLOG, DEST_EMAIL_FULL, DEST_PUBLISH, DEST_SHARE_LINK, botDestination, destinationFamily,
  destinationSubject, grantDestination, isReleaseDestination, listReleases, privateReleaseCovers,
  withdrawRelease, writeRelease,
} = await import("../servers/gateway/reports/private-release.js");
const {
  ASK_LEDGER_FILE, NOTICE_LEDGER_FILE, destinationName, listPrivateLayerAsks, noticeBudget,
  privateLayersNoticeText, recordPrivateLayerAsk, dropPrivateLayerAsk,
} = await import("../servers/gateway/reports/private-layer-notices.js");
const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
const {
  CONTENT_CHANGED_TEXT, PRIVATE_LAYER_CHOICE_TEXT, RELEASE_LEDGER_FULL_TEXT, RELEASE_LEDGER_UNUSABLE_TEXT,
} = await import("../servers/gateway/reports/private-layer-api-copy.js");

const PROJECT = 7;
const OWNER = Object.freeze({ kind: "owner" });
const T0 = 1_700_000_000_000;
const SET = "subdivisions";
const open = [];

after(() => {
  for (const db of open) { try { db.close(); } catch { /* closed */ } }
});

let n = 0;

/** One scratch crow.db, the project, and a report whose head revision draws one PRIVATE set. */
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
  const dirPath = boundaryDirFor(PROJECT);
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, `${SET}.provenance.json`), JSON.stringify({
    id: SET, title: "Synthetic districts", source: "Synthetic squares", licence: "unverified",
    retrieved: "2026-12-07", joinKey: "region_id", features: 1, audience: "private",
  }), "utf8");
  writeFileSync(join(dirPath, `${SET}.geojson`), JSON.stringify({ type: "FeatureCollection", features: [] }), "utf8");
  const report = await createReport(db, { projectId: PROJECT, owner: "owner", botId: null, title: "Weekly listings" });
  const saved = await saveRecipe(db, {
    reportId: report.id,
    authorKind: "owner",
    recipe: {
      blocks: [{
        id: "m1", type: "layered_map",
        settings: { title: "Search area", layers: [{ boundarySet: SET, style: "outline", label: SET }] },
      }],
    },
  });
  const receipt = boundarySetReceipt(boundaryDirFor(PROJECT), SET);
  return {
    db,
    report: { ...report, recipe_rev: saved.rev },
    rev: saved.rev,
    drawn: [{ id: SET, digest: receipt.digest }],
  };
}

const covers = (db, report, rev, drawn, destination) => privateReleaseCovers(db, {
  report, destination, recipeRev: rev, drawnSets: drawn,
});

test("the destination enum: the four fixed places and one requester", () => {
  for (const destination of [DEST_EMAIL_FULL, DEST_SHARE_LINK, DEST_PUBLISH, DEST_BLOG]) {
    assert.equal(isReleaseDestination(destination), true, destination);
    assert.equal(destinationFamily(destination), destination);
  }
  assert.equal(botDestination("bot-1"), "bot:bot-1");
  assert.equal(grantDestination("sg_abcdefghijklmnopqrstuv"), "grant:sg_abcdefghijklmnopqrstuv");
  assert.deepEqual(destinationSubject("bot:bot-1"), { family: "bot", id: "bot-1" });
  assert.deepEqual(destinationSubject("grant:g1"), { family: "grant", id: "g1" });
  assert.equal(destinationFamily("bot:bot-1"), "bot");
  assert.equal(destinationFamily("grant:g1"), "grant");
  // A second colon, a path, an empty id and a made-up place are all refused.
  for (const bad of ["bot:a:b", "bot:../x", "bot:", "grant:", "bogus", "publish:1", "", null, 7]) {
    assert.equal(isReleaseDestination(bad), false, String(bad));
  }
  for (const bad of ["bot:a:b", "bot:../x", "bot:", "grant:", "publish:1", "", null, 7]) {
    assert.equal(botDestination(bad), "", String(bad));
  }
});

test("a release covers exactly its destination, revision and drawn sets — and a withdrawal ends it", async () => {
  const { db, report, rev, drawn } = await freshDb();
  const bot = botDestination("bot-1");
  const written = await writeRelease(db, {
    report, destination: bot, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER,
  });
  assert.equal(written.scope, String(rev));
  assert.equal(await covers(db, report, rev, drawn, bot), true);
  assert.equal(await covers(db, report, rev, drawn, DEST_BLOG), false, "one destination at a time");
  assert.equal(await covers(db, { ...report }, rev + 1, drawn, bot), false, "one revision at a time");
  assert.equal(await covers(db, report, rev, [{ id: SET, digest: "0".repeat(64) }], bot), false,
    "a changed receipt is not covered");

  await withdrawRelease(db, { reportId: report.id, destination: bot, recipeRev: rev, actor: OWNER });
  assert.equal(await covers(db, report, rev, drawn, bot), false, "withdrawn covers nothing");
});

test("a private-reports-only project is never covered and never written", async () => {
  const { db, report, rev, drawn } = await freshDb();
  writeFileSync(reportsPrivatePath(HOME), JSON.stringify({
    projects: [{ id: PROJECT, uuid: "a".repeat(32), slug: "weekly-listings" }],
  }), { mode: 0o600 });
  try {
    await assert.rejects(
      () => writeRelease(db, {
        report, destination: DEST_BLOG, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER,
      }),
      (err) => err.code === "private_only_project",
    );
    assert.equal(await covers(db, report, rev, drawn, DEST_BLOG), false);
  } finally {
    rmSync(reportsPrivatePath(HOME), { force: true });
  }
});

test("the bell is capped at one notice per (report, destination, revision) per 24 h", async () => {
  const one = await noticeBudget({ reportId: "rpt-aaaaaaaaaaaaaaaa", destination: DEST_BLOG, recipeRev: 1, now: T0 });
  assert.equal(one, true);
  const again = await noticeBudget({ reportId: "rpt-aaaaaaaaaaaaaaaa", destination: DEST_BLOG, recipeRev: 1, now: T0 + 60_000 });
  assert.equal(again, false, "the same key inside 24 h does not ring again");
  const otherDestination = await noticeBudget({
    reportId: "rpt-aaaaaaaaaaaaaaaa", destination: DEST_PUBLISH, recipeRev: 1, now: T0 + 60_000,
  });
  assert.equal(otherDestination, true, "another destination has its own cap");
  const later = await noticeBudget({
    reportId: "rpt-aaaaaaaaaaaaaaaa", destination: DEST_BLOG, recipeRev: 1, now: T0 + 24 * 60 * 60 * 1000 + 1,
  });
  assert.equal(later, true, "and the cap frees up after a day");
  assert.ok(NOTICE_LEDGER_FILE.endsWith(".json"), "the cap lives in a host file, never crow.db");
});

test("an ask names the requester and the run, and the owner's page can drop it", async () => {
  const { db, report } = await freshDb();
  await recordPrivateLayerAsk({
    reportId: report.id, destination: botDestination("bot-1"), runId: "rrn-0123456789abcdef",
    recipeRev: 1, layerIds: [SET, "not a set id", SET], now: T0,
  });
  const listed = await listPrivateLayerAsks({ reportId: report.id, now: T0 + 1000 });
  assert.equal(listed.fault, null);
  assert.equal(listed.asks.length, 1);
  assert.equal(listed.asks[0].destination, "bot:bot-1");
  assert.equal(listed.asks[0].runId, "rrn-0123456789abcdef");
  assert.deepEqual(listed.asks[0].layerIds, [SET], "ids only, deduplicated, and never a non-id");

  assert.equal(await dropPrivateLayerAsk({ reportId: report.id, destination: "bot:bot-1" }), true);
  assert.deepEqual((await listPrivateLayerAsks({ reportId: report.id, now: T0 + 1000 })).asks, []);
  assert.ok(ASK_LEDGER_FILE.endsWith(".json"));
  void db;
});

test("the approved owner notice says the destination in the owner's words, and is safeText-clean", () => {
  const en = privateLayersNoticeText({
    title: "Weekly listings", layers: ["Synthetic districts"],
    destinations: [DEST_EMAIL_FULL, DEST_BLOG], lang: "en",
  });
  assert.equal(en,
    "Weekly listings draws private map layers (Synthetic districts) that you haven't allowed for"
    + " full email or the blog, so nothing went there. Open it to choose.");
  const es = privateLayersNoticeText({
    title: "Listados semanales", layers: ["Distritos sintéticos"], destinations: [DEST_BLOG], lang: "es",
  });
  assert.equal(es,
    "Listados semanales dibuja capas privadas del mapa (Distritos sintéticos) que no has permitido para"
    + " el blog, así que no se envió nada. Ábrelo para elegir.");
  // A title from a file may carry control characters: they are made visible, never sent raw.
  const dirty = privateLayersNoticeText({
    title: "Weekly\u001b[31m listings", layers: ["Synthetic districts"], destinations: [DEST_BLOG], lang: "en",
  });
  assert.ok(!dirty.includes("\u001b"), "no raw escape reaches the bell");
  assert.match(dirty, /\\u001b/i);
  // A run whose layers have no title names the approved fallback.
  const fallback = privateLayersNoticeText({ title: "Weekly listings", layers: [], destinations: [DEST_BLOG], lang: "en" });
  assert.match(fallback, /\(the layers it drew\)/);
});

test("every destination name and both new dialog lines are the approved values, in EN and ES", () => {
  assert.equal(destinationName(DEST_EMAIL_FULL, "en"), "full email");
  assert.equal(destinationName(DEST_EMAIL_FULL, "es"), "correo completo");
  assert.equal(destinationName(DEST_SHARE_LINK, "en"), "share links");
  assert.equal(destinationName(DEST_SHARE_LINK, "es"), "enlaces para compartir");
  assert.equal(destinationName(DEST_PUBLISH, "en"), "publishing");
  assert.equal(destinationName(DEST_PUBLISH, "es"), "publicación");
  assert.equal(destinationName(DEST_BLOG, "en"), "the blog");
  assert.equal(destinationName(DEST_BLOG, "es"), "el blog");
  assert.equal(destinationName("bot:bot-1", "en"), "the bot bot-1");
  assert.equal(destinationName("bot:bot-1", "es"), "el bot bot-1");
  assert.equal(destinationName("bot:bot-1", "en", { bot: "Robin" }), "the bot Robin");
  assert.equal(destinationName("grant:g1", "en"), "the connected session g1");
  assert.equal(destinationName("grant:g1", "es"), "la sesión conectada g1");

  assert.equal(translations["projectReports.privateLayers.notAllTicked"].en,
    "To go live, tick every place listed, or first change who gets the report so it doesn't reach the places you leave unticked.");
  assert.equal(translations["projectReports.privateLayers.notAllTicked"].es,
    "Para publicarlo, marca todos los lugares de la lista o cambia antes quién recibe el informe para que no llegue a los lugares que dejes sin marcar.");
  assert.equal(translations["projectReports.privateLayers.inForce"].en, "in force");
  assert.equal(translations["projectReports.privateLayers.inForce"].es, "vigente");
  assert.equal(translations["projectReports.privateLayers.notInForce"].en, "not in force");
  assert.equal(translations["projectReports.privateLayers.notInForce"].es, "no vigente");
});

test("the four API sentences are the approved lines, verbatim", () => {
  assert.equal(PRIVATE_LAYER_CHOICE_TEXT,
    "This report shows private map layers. Choose where they may go, or change who gets the report.");
  assert.equal(RELEASE_LEDGER_UNUSABLE_TEXT,
    "The list of allowed private layers can't be read, so nothing was allowed. Restore it from your backups.");
  assert.equal(RELEASE_LEDGER_FULL_TEXT,
    "The list of allowed private layers is full, so nothing was allowed. Withdraw some entries first.");
  assert.equal(CONTENT_CHANGED_TEXT,
    "This report changed after you opened this, so nothing was allowed. Look again and choose.");
});

test("listReleases shows a live entry whose row does not verify as not in force", async () => {
  const { db, report, rev, drawn } = await freshDb();
  await writeRelease(db, { report, destination: DEST_PUBLISH, recipeRev: rev, setIds: [SET], setDigests: drawn, actor: OWNER });
  const before = await listReleases(db, { report });
  const entry = before.entries.find((row) => row.destination === DEST_PUBLISH);
  assert.equal(entry.state, "live");
  assert.equal(entry.verified, true);
  // A row a bot deleted (or a generation the ledger no longer accepts): the entry is still listed, and it
  // covers nothing — which is what the page and the CLI both say.
  await db.execute({
    sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?",
    args: [report.id, `private_release:${DEST_PUBLISH}:${rev}`],
  });
  const after = await listReleases(db, { report });
  const stale = after.entries.find((row) => row.destination === DEST_PUBLISH);
  assert.equal(stale.verified, false);
  assert.equal(await covers(db, report, rev, drawn, DEST_PUBLISH), false, "and it covers nothing");
});