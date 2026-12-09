// Round 3, item 5 (the LOWs): the ledgers that decide only a notice or a question never go quiet for good, the
// two host seams are FIRST-WINS, and the mail seal's own version is required after its MAC verifies.
//
//   - `report-private-notices.json` / `report-private-asks.json` are pruned before their size check, and a file
//     that still cannot be used (unparsable, another shape, past the cap with the expired entries gone) is
//     RESET to empty with one line, so notices ring again instead of stopping for good. A file that is not a
//     private regular file of ours is a fault and is left alone: a fault must not become a flood.
//   - `installPrivateReleaseImpl` / `installReportsSealImpl` are first-wins (`peer-bearer.js`'s rule): a second
//     install is IGNORED and says so once, because a later one could swap the host half for one that says yes.
//   - `readSealedRun` requires `v === MAIL_SEAL_VERSION` AFTER the MAC: a record a future (or an older) writer
//     signed under another version still verifies its own MAC, and must still be refused.
//
// Nothing here starts a server and nothing is sent.
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "private-release-r3-lows-"));
process.env.CROW_DATA_DIR = join(root, "master");
process.env.CROW_HOME = join(root, "home");
delete process.env.CROW_DB_PATH;
process.env.CROW_TASKS_DB_PATH = join(root, "master", "tasks.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
mkdirSync(join(process.env.CROW_HOME, "secrets"), { recursive: true, mode: 0o700 });

const {
  ASK_LEDGER_FILE, NOTICE_LEDGER_FILE, ASK_WINDOW_MS, MAX_ASK_LEDGER_BYTES, MAX_NOTICE_LEDGER_BYTES,
  NOTICE_WINDOW_MS, listPrivateLayerAsks, noticeBudget, recordPrivateLayerAsk,
} = await import("../servers/gateway/reports/private-layer-notices.js");
const {
  clearPrivateRelease, installPrivateReleaseImpl, privateReleaseInstalled, releaseCovers,
} = await import("../servers/shared/private-release-seam.js");
const {
  clearReportsSeal, installReportsSealImpl, readVerifiedRunSeal, reportsSealInstalled,
} = await import("../servers/shared/reports-seal-seam.js");
const { MAIL_SEAL_VERSION } = await import("../servers/gateway/reports/mail-seal.js");

const HOME = process.env.CROW_HOME;
const T0 = 1_700_000_000_000;
const REPORT = "rpt-0123456789abcdef";
const pathOf = (name) => join(HOME, "secrets", name);

after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  for (const name of [NOTICE_LEDGER_FILE, ASK_LEDGER_FILE]) {
    try { rmSync(pathOf(name), { force: true }); } catch { /* not there */ }
  }
});

const writeLedger = (name, body) => writeFileSync(pathOf(name),
  typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 });
const readLedger = (name) => JSON.parse(readFileSync(pathOf(name), "utf8"));

/** One operator line captured while `fn` runs (the repair line is per file per process). */
async function withWarnings(fn) {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  try {
    await fn();
  } finally {
    console.warn = warn;
  }
  return warnings;
}

/* ------------------------------------------------------------- the notice ledger */

test("an unparsable notice ledger is reset, so the next ask rings the bell again", async () => {
  writeLedger(NOTICE_LEDGER_FILE, "{this is not json");
  let rang = false;
  const warnings = await withWarnings(async () => {
    rang = await noticeBudget({ reportId: REPORT, destination: "bot:bobby", recipeRev: 1, now: T0 });
  });
  assert.equal(rang, true, "the slot was taken: notices are not silent for good");
  const doc = readLedger(NOTICE_LEDGER_FILE);
  assert.equal(doc.v, 1);
  assert.deepEqual(Object.keys(doc.entries), [`${REPORT}:bot:bobby:1`], "the file was reset and the new slot written");
  assert.equal(warnings.filter((line) => line.includes("reset the")).length, 1, "ONE operator line");
});

test("an oversized notice ledger is pruned first, and reset only when pruning cannot save it", async () => {
  const now = T0;
  // Every entry is EXPIRED: pruning brings the file well under its cap, so it is SHRUNK rather than reset and
  // the old slots free up. (A few long keys, so the fixture is over the cap without a huge object.)
  const pad = "x".repeat(20000);
  const expired = {};
  for (let i = 0; i < 80; i += 1) expired[`${REPORT}:bot:${pad}${i}:1`] = now - NOTICE_WINDOW_MS * 2;
  writeLedger(NOTICE_LEDGER_FILE, { v: 1, entries: expired });
  assert.ok(statSync(pathOf(NOTICE_LEDGER_FILE)).size > MAX_NOTICE_LEDGER_BYTES, "the fixture really is past the cap");
  assert.equal(await noticeBudget({ reportId: REPORT, destination: "bot:fresh", recipeRev: 1, now }), true);
  const pruned = readLedger(NOTICE_LEDGER_FILE);
  assert.deepEqual(Object.keys(pruned.entries), [`${REPORT}:bot:fresh:1`], "the expired slots are gone, the new one kept");
  assert.ok(statSync(pathOf(NOTICE_LEDGER_FILE)).size < MAX_NOTICE_LEDGER_BYTES);

  // Every entry is FRESH: pruning cannot help, so the file is reset to empty (one line) and the bell rings.
  const fresh = {};
  for (let i = 0; i < 80; i += 1) fresh[`${REPORT}:bot:${pad}${i}:1`] = now - 1000;
  writeLedger(NOTICE_LEDGER_FILE, { v: 1, entries: fresh });
  let rang = false;
  const warnings = await withWarnings(async () => {
    rang = await noticeBudget({ reportId: REPORT, destination: "bot:after", recipeRev: 1, now });
  });
  assert.equal(rang, true, "a ledger nobody can use never silences the bell");
  assert.deepEqual(Object.keys(readLedger(NOTICE_LEDGER_FILE).entries), [`${REPORT}:bot:after:1`]);
  assert.ok(warnings.filter((line) => line.includes("private-layers")).length <= 1,
    "at most ONE operator line per file per process (a repeating fault never floods the log)");
});

test("the ask ledger repairs itself too, and a file that is not ours is left alone", async () => {
  // An unparsable ask ledger reads as empty (not as a fault) and is reset on the next write.
  writeLedger(ASK_LEDGER_FILE, "not json at all");
  assert.deepEqual(await listPrivateLayerAsks({ reportId: REPORT, now: T0 }), { asks: [], fault: null },
    "no fault: the page still works");
  assert.equal(await recordPrivateLayerAsk({
    reportId: REPORT, destination: "bot:bobby", runId: "rrn-aaaa", recipeRev: 1, layerIds: ["districts"], now: T0,
  }), true);
  assert.equal((await listPrivateLayerAsks({ reportId: REPORT, now: T0 })).asks.length, 1);

  // An oversized ask ledger whose questions are all EXPIRED is pruned; one whose questions are fresh is reset.
  const pad = "y".repeat(20000);
  const expired = {};
  for (let i = 0; i < 80; i += 1) {
    expired[`${REPORT}:bot:${pad}${i}`] = {
      destination: `bot:old${i}`, run_id: null, recipe_rev: "1", artifact_id: null, artifact_n: null,
      layer_ids: ["districts"], at: T0 - ASK_WINDOW_MS * 2,
    };
  }
  writeLedger(ASK_LEDGER_FILE, { v: 1, entries: expired });
  assert.ok(statSync(pathOf(ASK_LEDGER_FILE)).size > MAX_ASK_LEDGER_BYTES, "the fixture is past the cap");
  assert.deepEqual((await listPrivateLayerAsks({ reportId: REPORT, now: T0 })).asks, []);
  assert.deepEqual(readLedger(ASK_LEDGER_FILE).entries, {}, "every expired question was pruned");

  const fresh = {};
  for (let i = 0; i < 80; i += 1) {
    fresh[`${REPORT}:bot:${pad}${i}`] = {
      destination: `bot:new${i}`, run_id: null, recipe_rev: "1", artifact_id: null, artifact_n: null,
      layer_ids: ["districts"], at: T0 - 1000,
    };
  }
  writeLedger(ASK_LEDGER_FILE, { v: 1, entries: fresh });
  assert.deepEqual((await listPrivateLayerAsks({ reportId: REPORT, now: T0 })).asks, []);
  assert.deepEqual(readLedger(ASK_LEDGER_FILE).entries, {}, "still past the cap, so it was reset");

  // A SYMLINK is not a ledger of ours: a fault, and the target is untouched.
  const outside = join(root, "outside-asks.json");
  writeFileSync(outside, JSON.stringify({ v: 1, entries: {} }), { mode: 0o600 });
  rmSync(pathOf(ASK_LEDGER_FILE), { force: true });
  symlinkSync(outside, pathOf(ASK_LEDGER_FILE));
  assert.equal((await listPrivateLayerAsks({ reportId: REPORT, now: T0 })).fault, "unreadable");
  assert.equal(readFileSync(outside, "utf8"), JSON.stringify({ v: 1, entries: {} }),
    "never rewritten through a symlink");
});

/* ------------------------------------------------------------------------ the two seams */

test("both host seams are first-wins: a second install is ignored and changes nothing", async () => {
  clearReportsSeal();
  clearPrivateRelease();
  assert.equal(reportsSealInstalled(), false);
  assert.equal(privateReleaseInstalled(), false);
  const warnings = await withWarnings(async () => {
    assert.equal(installReportsSealImpl({
      readSealedRun: async (db, input) => ({ ok: true, fields: { who: "first", runId: input.runId } }),
    }), true);
    assert.equal(installReportsSealImpl({ readSealedRun: async () => ({ ok: true, fields: { who: "second" } }) }), false,
      "the second install is refused");
    assert.equal((await readVerifiedRunSeal({}, { reportId: "r", runId: "u" })).fields.who, "first",
      "the first verifier is still the one in force");
    assert.equal(reportsSealInstalled(), true);

    assert.equal(installPrivateReleaseImpl({ covers: async () => true, note: async () => {} }), true);
    assert.equal(installPrivateReleaseImpl({ covers: async () => true, note: async () => {} }), false);
    assert.equal(privateReleaseInstalled(), true);
  });
  // One line per seam, and only for the ignored install.
  assert.equal(warnings.filter((line) => line.includes("[reports-seal]")).length, 1);
  assert.equal(warnings.filter((line) => line.includes("[private-release]")).length, 1);

  // A cleared slot is empty again, and a fresh install wins.
  clearReportsSeal();
  assert.equal(reportsSealInstalled(), false);
  assert.deepEqual(await readVerifiedRunSeal({}, { reportId: "r", runId: "u" }), { ok: false, reason: "no-seal" });
  assert.equal(installReportsSealImpl({
    readSealedRun: async () => ({ ok: false, reason: "unsealed" }),
  }), true);
  assert.equal((await readVerifiedRunSeal({}, { reportId: "r", runId: "u" })).reason, "unsealed");

  clearPrivateRelease();
  assert.equal(privateReleaseInstalled(), false);
  assert.equal(await releaseCovers({}, {}), false, "nothing installed covers nothing");
});

/* ---------------------------------------------------------------------- the mail seal version */

test("the mail seal's own version is required after its MAC verifies", () => {
  assert.equal(MAIL_SEAL_VERSION, 2, "a bump is a deliberate act; this test says so out loud");
  const source = readFileSync(new URL("../servers/gateway/reports/mail-seal.js", import.meta.url), "utf8");
  assert.match(source, /if \(fields\.v !== MAIL_SEAL_VERSION\) return refuse\("seal_mismatch"\);/,
    "the version is checked on the MAC-verified record");
});