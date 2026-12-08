/**
 * The bell after the update (Reports Task 6d): snapshot the old public-origin row ONCE, and tell the
 * owner ONCE, at boot, that public report links are off until they save an address.
 *
 * WHY IT EXISTS: before 6d the public origin lived in a `dashboard_settings` row a contained bot could
 * write; 6d reads an owner file instead. An install that never saved one sends no public links at all,
 * so the owner would only learn it from a mail that quietly stopped carrying a link.
 *
 * What this suite pins:
 *   1. the first boot after the update SNAPSHOTS the old row into
 *      `secrets/reports-public-origin-legacy.json` — `{seenAt, value}` — once, and never rewrites it: a
 *      row inserted AFTER that snapshot is never announced (and never offered);
 *   2. one bell, in the owner's language, when the snapshot holds an address and no owner origin file
 *      does — and never a second one, however many boots follow; the claim is the snapshot's own
 *      `bellAt` (never a `dashboard_settings` row);
 *   3. no bell when an owner origin file exists (a present-but-unusable one included: Save fixes that,
 *      not a notice), when the snapshot holds no address, when the snapshot is unusable, and when the
 *      owner has already answered the prompt;
 *   4. `bellAt` is written BEFORE the send and given back when the send fails, so a failed bell tries
 *      again at the next boot instead of going silent;
 *   5. the boot entry point snapshots and then rings with its own database client, closed inside, and
 *      boot/post-listen.js rings it from the same `if (!noAuth)` block as every other boot notice;
 *   6. the body is the approved `bell` string, byte for byte, in EN and ES.
 *
 * Scratch only: an in-memory database with the two tables this needs, and a temp CROW_HOME.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";

const SCRATCH = mkdtempSync(join(tmpdir(), "reports-public-links-bell-"));
const HOME = join(SCRATCH, "home");
mkdirSync(join(HOME, "secrets"), { recursive: true, mode: 0o700 });

after(() => rmSync(SCRATCH, { recursive: true, force: true }));

const { createNotification } = await import("../servers/shared/notifications.js");
const { writeReportsPublicOrigin } = await import("../servers/shared/reports-link-files.js");
const { publicReportLinksStrings } = await import("../servers/shared/reports-public-links-strings.js");
const {
  ringReportsPublicLinksBell, runReportsPublicLinksBell, snapshotReportOriginLegacy,
  REPORTS_PUBLIC_LINKS_BELL_SOURCE, REPORTS_PUBLIC_LINKS_ACTION_URL,
} = await import("../servers/gateway/boot/reports-public-links-bell.js");

const LEGACY_KEY = "reports.public_origin";
const ORIGIN = "https://reports.example.com";

/** The two tables this file needs, in the shapes the real schema has. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS dashboard_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'system',
    source TEXT,
    title TEXT NOT NULL,
    body TEXT,
    priority TEXT NOT NULL DEFAULT 'normal',
    action_url TEXT,
    metadata TEXT,
    is_read INTEGER NOT NULL DEFAULT 0,
    is_dismissed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT,
    schedule_id INTEGER,
    expires_at TEXT,
    snoozed_until TEXT
  );
`;

async function freshDb() {
  const db = createClient({ url: "file::memory:" });
  await db.executeMultiple(SCHEMA);
  return db;
}

const setting = async (db, key) =>
  (await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [key] })).rows[0]?.value ?? null;

const setSetting = (db, key, value) => db.execute({
  sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES (?, ?)",
  args: [key, value],
});

const notes = async (db) =>
  (await db.execute({ sql: "SELECT * FROM notifications ORDER BY id", args: [] })).rows;

/** The bell with the REAL createNotification, minus the network fan-out. */
const notifyQuietly = (db, opts) => createNotification(db, { ...opts, deliver: false });
const quiet = { log() {}, warn() {} };

const MARKER = join(HOME, "secrets", "reports-public-origin-legacy.json");
const ORIGIN_PATH = join(HOME, "secrets", "reports-public-origin.json");

/** A home as it is BEFORE this version ever booted: no snapshot, no owner origin file. */
const clearOriginFile = () => rmSync(ORIGIN_PATH, { force: true });
const clearMarker = () => rmSync(MARKER, { force: true });
const readMarker = () => JSON.parse(readFileSync(MARKER, "utf8"));

/** One "boot": the one-time snapshot, then the bell decision — both against the temp home. */
const boot = async (db, over = {}) => {
  await snapshotReportOriginLegacy({ db, crowHome: HOME, log: quiet });
  return ringReportsPublicLinksBell({ db, notify: notifyQuietly, crowHome: HOME, log: quiet, ...over });
};

/** A fresh install for the next case: no snapshot, no owner file. */
const freshInstall = () => { clearOriginFile(); clearMarker(); };

// ─── 1. the one bell ───────────────────────────────────────────────────

test("with a legacy row and no owner file it rings ONCE, and every later boot is silent", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    assert.deepEqual(await boot(db), { sent: true, reason: "sent" });

    const rows = await notes(db);
    assert.equal(rows.length, 1, "exactly ONE owner notification");
    assert.equal(rows[0].body, publicReportLinksStrings("en").bell, "the approved bell string");
    assert.equal(rows[0].title, publicReportLinksStrings("en").title, "titled as the settings block");
    assert.equal(rows[0].source, REPORTS_PUBLIC_LINKS_BELL_SOURCE);
    assert.equal(rows[0].action_url, REPORTS_PUBLIC_LINKS_ACTION_URL, "it opens the block that saves the address");

    // The BOOT SNAPSHOT is the record: the row's value once, and the claim beside it.
    const marker = readMarker();
    assert.equal(marker.value, ORIGIN, "the snapshot holds the row's value at that first boot");
    assert.equal(typeof marker.seenAt, "string", "with when it was taken");
    assert.notEqual(marker.bellAt, null, "the bell's claim lives in the same file");
    // ... and NOT a dashboard_settings key any more.
    const claimed = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM dashboard_settings WHERE key LIKE 'reports%nudged%'", args: [],
    });
    assert.equal(claimed.rows[0].n, 0, "no claim row in the bot-writable database");

    assert.deepEqual(await boot(db), { sent: false, reason: "already" });
    assert.deepEqual(await boot(db), { sent: false, reason: "already" });
    assert.equal((await notes(db)).length, 1, "never twice");
  } finally {
    db.close();
  }
});

test("the boot snapshot is taken ONCE: a row inserted AFTER it is never announced", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    // First boot after the update, with no old row at all.
    assert.deepEqual(await boot(db), { sent: false, reason: "no-legacy-row" });
    assert.equal(readMarker().value, null, "the snapshot says: no address at first boot");

    // A bot writes the old row afterwards. The snapshot is never rewritten, so nothing is announced.
    await setSetting(db, LEGACY_KEY, ORIGIN);
    assert.deepEqual(await boot(db), { sent: false, reason: "no-legacy-row" });
    assert.equal(readMarker().value, null, "still no value in the snapshot");
    assert.equal((await notes(db)).length, 0, "nothing was sent");
    assert.equal(readMarker().bellAt, null, "and nothing was claimed");
  } finally {
    clearMarker();
    db.close();
  }
});

test("the owner's language setting decides the words (ES)", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    await setSetting(db, "language", "es");
    assert.equal((await boot(db)).sent, true);
    const rows = await notes(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body, publicReportLinksStrings("es").bell);
  } finally {
    db.close();
  }
});

// ─── 2. the silences ──────────────────────────────────────────────────

test("never rings when an owner origin file exists", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    writeReportsPublicOrigin({ crowHome: HOME }, ORIGIN);
    assert.deepEqual(await boot(db), { sent: false, reason: "file" });
    assert.equal((await notes(db)).length, 0, "nothing was sent");
    assert.equal(readMarker().bellAt, null, "and nothing was claimed");
    assert.equal(readMarker().value, ORIGIN, "the snapshot is still taken: it is a boot fact, not a notice");
  } finally {
    clearOriginFile();
    db.close();
  }
});

test("a present-but-unusable origin file is still a file: no bell, Save is how that is fixed", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    // The reader refuses a loose mode, and the file still exists.
    writeReportsPublicOrigin({ crowHome: HOME }, ORIGIN);
    const { chmodSync } = await import("node:fs");
    chmodSync(ORIGIN_PATH, 0o644);
    assert.deepEqual(await boot(db), { sent: false, reason: "file" });
    assert.equal((await notes(db)).length, 0);
  } finally {
    clearOriginFile();
    db.close();
  }
});

test("never rings without a legacy row", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    assert.deepEqual(await boot(db), { sent: false, reason: "no-legacy-row" });
    assert.equal((await notes(db)).length, 0);
    assert.equal(readMarker().bellAt, null, "no claim either");

    // An empty value is no row for this purpose.
    await setSetting(db, LEGACY_KEY, "   ");
    assert.deepEqual(await boot(db), { sent: false, reason: "no-legacy-row" });
    assert.equal((await notes(db)).length, 0);
  } finally {
    clearMarker();
    db.close();
  }
});

test("an owner who already answered the prompt is not rung at", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    const { resolveReportOriginLegacy } = await import("../servers/shared/reports-link-files.js");
    await snapshotReportOriginLegacy({ db, crowHome: HOME, log: quiet });
    await resolveReportOriginLegacy({ crowHome: HOME }, "ignored");
    assert.deepEqual(await boot(db), { sent: false, reason: "resolved" });
    assert.equal((await notes(db)).length, 0, "the notice would only repeat a question already answered");
  } finally {
    clearMarker();
    db.close();
  }
});

// ─── 3. a failed send gives the claim back ─────────────────────────────

test("a send that fails releases the claim, so the next boot rings instead of going silent", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    const boom = async () => { throw new Error("the bell is down"); };
    assert.deepEqual(await boot(db, { notify: boom }), { sent: false, reason: "error" });
    assert.equal(readMarker().bellAt, null, "the claim was given back");
    assert.equal((await notes(db)).length, 0);
    // The next boot tries again and succeeds.
    assert.deepEqual(await boot(db), { sent: true, reason: "sent" });
    assert.equal((await notes(db)).length, 1);
  } finally {
    db.close();
  }
});

// ─── 4. the boot entry point, and the boot wiring ──────────────────────

test("the boot entry point snapshots, rings, opens its own client and closes it", async () => {
  const db = await freshDb();
  try {
    freshInstall();
    await setSetting(db, LEGACY_KEY, ORIGIN);
    let closed = false;
    const result = await runReportsPublicLinksBell({
      dbFactory: () => ({ execute: (...a) => db.execute(...a), close: () => { closed = true; db.close(); } }),
      notify: notifyQuietly,
      crowHome: HOME,
      log: quiet,
    });
    assert.equal(result.sent, true);
    assert.equal(closed, true, "the client it opened is closed");
    assert.equal(readMarker().value, ORIGIN, "the snapshot is the entry point's first job");

    // A factory that throws is caught, never thrown into the boot path.
    const failed = await runReportsPublicLinksBell({
      dbFactory: () => { throw Object.assign(new Error("no database"), { code: "EOPEN" }); },
      crowHome: HOME,
      log: { log() {}, warn() {} },
    });
    assert.deepEqual(failed, { sent: false, reason: "error" });
  } finally {
    db.close();
  }
});

test("boot/post-listen.js rings it once, from the same non---no-auth block as the other boot notices", () => {
  const src = readFileSync(new URL("../servers/gateway/boot/post-listen.js", import.meta.url), "utf8");
  assert.match(src, /import\("\.\/reports-public-links-bell\.js"\)/, "the boot path loads the module");
  assert.match(src, /runReportsPublicLinksBell\(\)/, "and calls its boot entry point");
  // The call is guarded by `if (!noAuth)`: a loopback companion has no operator dashboard to notice on.
  const callAt = src.indexOf("runReportsPublicLinksBell()");
  const guardAt = src.lastIndexOf("if (!noAuth)", callAt);
  assert.ok(guardAt > -1 && guardAt < callAt, "inside an `if (!noAuth)` block");
  assert.ok(callAt - guardAt < 700, "and in the same statement as that guard");
});