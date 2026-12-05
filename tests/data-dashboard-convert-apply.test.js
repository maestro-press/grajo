// `convert-case-studies --apply` is an OWNER CLI on this instance's LIVE crow.db: the target, the owner
// seal, the backup, the plan-then-write order, the ledger and every refusal it makes.
//
// EVERY test here builds a FAKE `CROW_HOME` in a temp dir (`<home>/data/crow.db` + `<home>/secrets/…`) and
// points `process.env.CROW_HOME` at it for the length of one run. No test ever opens a real `~/.crow*` file,
// and the fake home's directory name is not a `.crow*` home, so nothing here can be mistaken for one.
//
// What is pinned:
//   - the refusals: no CROW_HOME, a `--db` given with `--apply`, `--columns-from` in apply mode, no sign-off
//     flag, NO `--plan-digest` (and one that is not a digest at all), a plan digest that is not this run's
//     plan (both digests printed, nothing written, no backup), an unreadable keychain key (with nothing
//     written AND no backup), a corrupt ledger (left untouched), a target swapped for a symlink between the
//     plan and the first write, a SECOND apply while one holds the run lock, and a STALE run lock (reported,
//     left where it is, never taken over);
//   - a full apply: a 0600 backup that really holds the old rows, N draft dashboards born
//     `delivery_mode = 'dashboard'` with `bot_id NULL`, each head revision carrying a SEALED owner author
//     proof, no recipients / schedule / live seal / runs, the two old tables byte-identical, and N ledger
//     entries in a 0600 file beside the key;
//   - the plan is printed BEFORE the first write, and the plan digest it prints is the one the dry run of the
//     same data prints (the argument every apply test passes is that digest);
//   - a re-run skips every study (and takes no second backup), a run interrupted after study 2 resumes and
//     creates only the rest, and a ledgered dashboard that was deleted refuses instead of being recreated;
//   - the backup's FILE mode comes from a narrowed umask, never from SQLite: a pre-existing 0775 `backups`
//     directory (mkdir never changes one) still gets a 0600 copy, and the process umask is put back; a
//     `backups` directory that is a symlink, or is not this uid's, is refused before the VACUUM;
//   - once a draft exists, a recipe save that fails STOPS the run: one line names the draft to delete, no
//     ledger entry for that study, no further study, non-zero exit;
//   - the script is not a bot surface, the apply path loads no second SQLite library, and its read-only
//     handles come from the SAME `better-sqlite3` file `servers/db.js` resolves.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import Database from "better-sqlite3";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";
import { ownerSealedRevisions } from "../servers/gateway/reports/revision-author.js";
import { main, readOnlyDatabasePath } from "../scripts/data-dashboard/convert-case-studies.mjs";
import {
  backupLiveDb, backupPathOf, CONVERSION_LEDGER_FILENAME, conversionLedgerPathOf, liveTargetOf,
  parseConversionLedger, runLockPathOf,
} from "../scripts/data-dashboard/apply-case-studies.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
});

const DATASET = "tea_data.db";
const PROJECT = 7;

/** A directory this test owns, removed afterwards. Never named like a real `.crow*` home. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crow-case-study-apply-"));
  dirs.push(dir);
  return dir;
}

/** The libsql-shaped surface the bundle's init function takes, over a raw handle (the fixture's own). */
function asyncShim(raw) {
  const run = (arg) => {
    const sql = typeof arg === "string" ? arg : arg.sql;
    const args = typeof arg === "string" ? [] : (arg.args ?? []);
    const stmt = raw.prepare(sql);
    if (stmt.reader) {
      const rows = stmt.all(...args);
      return { rows, columns: rows.length ? Object.keys(rows[0]) : [], rowsAffected: 0, lastInsertRowid: 0 };
    }
    const info = stmt.run(...args);
    return { rows: [], columns: [], rowsAffected: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
  };
  return {
    async execute(arg) { return run(arg); },
    async executeMultiple(sql) { raw.exec(sql); return []; },
    async batch(statements) { return statements.map(run); },
  };
}

/** The three studies every full-apply test converts, in id order. */
const STUDIES = Object.freeze([
  { id: 1, title: "Tea exports" },
  { id: 2, title: "Bond elections" },
  { id: 3, title: "Bus routes" },
]);

/** One study's sections: a text block and a chart (dataset + chart) — blocks that always map. */
function addStudy(raw, study) {
  raw.prepare("INSERT INTO data_case_studies (id, project_id, title) VALUES (?, ?, ?)")
    .run(study.id, PROJECT, study.title);
  const section = raw.prepare(`INSERT INTO data_case_study_sections
      (id, case_study_id, section_type, sort_order, title, content, sql, config, caption)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  section.run(study.id * 10 + 1, study.id, "text", 1, `${study.title} intro`, "A paragraph.", null, null, null);
  section.run(
    study.id * 10 + 2, study.id, "chart", 2, null, null, "SELECT month, sales FROM monthly",
    JSON.stringify({ type: "bar", xCol: "month", yCol: "sales" }), null,
  );
}

/**
 * A fake Crow home: `<home>/data/crow.db` carrying the real reports schema plus the bundle's case-study
 * tables and the three studies, and (unless `key: false`) a valid keychain key in `<home>/secrets/`.
 */
async function makeHome({ studies = STUDIES, key = true } = {}) {
  const home = scratch();
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  if (key) {
    writeFileSync(
      join(home, "secrets", "keychain.key"),
      `${JSON.stringify({ v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") })}\n`,
      { mode: 0o600 },
    );
  }
  const raw = new Database(join(home, "data", "crow.db"));
  try {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS project_spaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, name TEXT, workspace_dir TEXT,
        status TEXT DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS data_backends (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, name TEXT, status TEXT
      );
      CREATE TABLE IF NOT EXISTS blog_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT
      );
      CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    `);
    raw.exec(REPORTS_DDL);
    raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
    raw.exec(REPORTS_RUNS_DDL);
    raw.exec(REPORTS_SEND_DDL);
    await initDataDashboardTables(asyncShim(raw));
    raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
    for (const study of studies) addStudy(raw, study);
  } finally {
    raw.close();
  }
  return home;
}

/** The live database file of one fake home. */
const liveFile = (home) => join(home, "data", "crow.db");

/** The keychain seed a fake home holds (what the owner's seal is verified against). */
function seedOfHome(home) {
  const doc = JSON.parse(readFileSync(join(home, "secrets", "keychain.key"), "utf8"));
  return Buffer.from(String(doc.key), "base64");
}

/** Read rows from a file READ ONLY (never creates one). */
function rows(file, sql, args = []) {
  const raw = new Database(file, { readonly: true });
  try {
    return raw.prepare(sql).all(...args);
  } finally {
    raw.close();
  }
}

/** Write to a file with a raw handle (the test's own, for the tamper cases). */
function exec(file, sql, args = []) {
  const raw = new Database(file);
  try {
    return raw.prepare(sql).run(...args);
  } finally {
    raw.close();
  }
}

/** The old tables exactly as stored: the before/after comparison. */
function dumpLegacy(file) {
  return JSON.stringify({
    studies: rows(file, "SELECT * FROM data_case_studies ORDER BY id"),
    sections: rows(file, "SELECT * FROM data_case_study_sections ORDER BY id"),
  });
}

const reportRows = (file) => rows(file, "SELECT * FROM reports ORDER BY created_at, id");

/** A text sink that also answers what has been written so far (for the before-the-first-write check). */
function capture() {
  let text = "";
  return {
    stream: { write: (chunk) => { text += chunk; return true; } },
    text: () => text,
  };
}

/** Run the CLI with `CROW_HOME` pointed at `home` (or UNSET when `home === null`) for the length of the run. */
async function runCli(argv, { home, hooks: hooksOf, livePaths } = {}) {
  const stdout = capture();
  const stderr = capture();
  const hooks = typeof hooksOf === "function" ? hooksOf(stdout) : hooksOf;
  const previous = process.env.CROW_HOME;
  if (home === null) delete process.env.CROW_HOME;
  else process.env.CROW_HOME = home;
  try {
    const code = await main({
      argv, stdout: stdout.stream, stderr: stderr.stream, hooks,
      ...(livePaths === undefined ? {} : { livePaths }),
    });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    if (previous === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = previous;
  }
}

/** A 64-hex digest that is certainly not this run's plan, for the tests that refuse before the check. */
const PLACEHOLDER_DIGEST = "0".repeat(64);

/**
 * The apply's argument line (the fake home IS the database, so no --db and no --columns-from), carrying the
 * plan digest the owner reviewed. A test that refuses before the digest check can leave it at the placeholder.
 */
const applyArgs = (digest = PLACEHOLDER_DIGEST) => [
  "--database", DATASET, "--apply", "--i-have-kevins-signoff", "--plan-digest", digest,
];

/**
 * The plan digest a DRY RUN prints for this home's own data: `<home>/data/crow.db` is copied and read
 * `--db` (read only), which is exactly what the owner reviews. Computed BEFORE any apply touches the home —
 * the plan only ever reads the two old tables, so it does not move — and with the guard's live list injected
 * so no test reads a real home.
 */
async function planDigestOf(home) {
  const copy = join(scratch(), "backup.db");
  copyFileSync(liveFile(home), copy);
  const jsonPath = join(scratch(), "plan.json");
  const run = await runCli(["--db", copy, "--database", DATASET, "--json", jsonPath], { home, livePaths: [] });
  assert.equal(run.code, 0, run.stderr);
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.match(plan.digest, /^[0-9a-f]{64}$/, "the plan carries its digest");
  assert.match(run.stdout, new RegExp(`Plan digest: ${plan.digest}`), "and the run prints it");
  return plan.digest;
}

/* ---------------------------------------------------------------------------------- the refusals */

test("apply refuses when CROW_HOME is not set (it never guesses a home)", async () => {
  const home = await makeHome();
  const before = dumpLegacy(liveFile(home));

  const run = await runCli(applyArgs(), { home: null });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /CROW_HOME is not set/);
  assert.match(run.stderr, /Nothing was written/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false, "no backup was taken");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "no ledger was written");
  assert.equal(dumpLegacy(liveFile(home)), before);
});

test("apply refuses a --db: apply names no database of its own", async () => {
  const home = await makeHome();
  const run = await runCli(
    ["--db", liveFile(home), "--database", DATASET, "--apply", "--i-have-kevins-signoff"],
    { home },
  );
  assert.equal(run.code, 1);
  assert.match(run.stderr, /names no database of its own/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false);
});

test("apply refuses --columns-from: the dry run is where columns are read", async () => {
  const home = await makeHome();
  const run = await runCli(
    [...applyArgs(), "--columns-from", join(scratch(), "dataset-copy.db")],
    { home },
  );
  assert.equal(run.code, 1);
  assert.match(run.stderr, /columns-from belongs to the dry run/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false);
});

test("apply refuses without --plan-digest: it never writes a plan nobody reviewed", async () => {
  const home = await makeHome();
  const before = dumpLegacy(liveFile(home));

  const run = await runCli(["--database", DATASET, "--apply", "--i-have-kevins-signoff"], { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /--apply needs --plan-digest/);
  assert.match(run.stderr, /Nothing was written/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false, "the refusal took no backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false);
  assert.equal(dumpLegacy(liveFile(home)), before);

  // A value that is not a digest at all is refused the same way, before anything is opened.
  const junk = await runCli(applyArgs("not-a-digest"), { home });
  assert.equal(junk.code, 1);
  assert.match(junk.stderr, /64 lower-case hex/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false);
});

test("apply refuses a plan digest that is not this run's plan, printing both, with nothing written", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const wrong = "f".repeat(64);
  const before = dumpLegacy(liveFile(home));

  const run = await runCli(applyArgs(wrong), { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /is not the digest of the plan this run built/);
  assert.ok(run.stderr.includes(wrong), "the digest the run was given is printed");
  assert.ok(
    run.stderr.includes(`This run's plan digest: ${digest}`),
    "and the digest of the plan it built is printed beside it",
  );
  assert.match(run.stderr, /Nothing was written/);
  assert.equal(reportRows(liveFile(home)).length, 0, "no dashboard was written");
  assert.equal(existsSync(join(home, "backups")), false, "a digest mismatch takes no backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "and writes no ledger");
  assert.equal(dumpLegacy(liveFile(home)), before);
});

test("apply refuses without the sign-off flag, and writes nothing at all", async () => {
  const home = await makeHome();
  const before = dumpLegacy(liveFile(home));

  const run = await runCli(["--database", DATASET, "--apply"], { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /i-have-kevins-signoff/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false, "the refusal took no backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false);
  assert.equal(dumpLegacy(liveFile(home)), before);
});

test("an unreadable keychain key refuses the run: nothing written, no backup", async () => {
  // The approvals module's owner save SILENTLY writes an unsealed revision when the key is missing, so the
  // apply checks the seed itself, before it opens anything for writing.
  const home = await makeHome({ key: false });
  const before = dumpLegacy(liveFile(home));

  const run = await runCli(applyArgs(), { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /keychain key/);
  assert.match(run.stderr, /Nothing was written/);
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false, "an unreadable key refuses BEFORE the backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false);
  assert.equal(dumpLegacy(liveFile(home)), before);
});

test("a corrupt ledger refuses the run, is left untouched and starts nothing over", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const ledgerPath = conversionLedgerPathOf(home);
  writeFileSync(ledgerPath, "{this is not json\n", { mode: 0o600 });
  const before = readFileSync(ledgerPath);

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /conversion ledger/);
  assert.match(run.stderr, /corrupt/);
  assert.equal(reportRows(liveFile(home)).length, 0, "a corrupt ledger converts nothing");
  assert.equal(existsSync(join(home, "backups")), false);
  assert.deepEqual(readFileSync(ledgerPath), before, "the corrupt ledger is left exactly as it was");
});

test("a target swapped for a symlink between the plan and the first write refuses, with nothing written", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);
  const replacement = join(scratch(), "replacement.db");
  copyFileSync(target, replacement);

  const run = await runCli(applyArgs(digest), {
    home,
    hooks: () => ({
      beforeFirstWrite() {
        // The plan was built from the real file; now the target path points somewhere else.
        renameSync(target, `${target}.moved-away`);
        symlinkSync(replacement, target);
      },
    }),
  });

  assert.equal(run.code, 1);
  assert.match(run.stderr, /no longer the same file/);
  assert.equal(reportRows(replacement).length, 0, "not one dashboard was written into the swapped-in file");
  assert.match(run.stdout, /Study 1:/, "the plan had already been printed");
  assert.equal(
    existsSync(conversionLedgerPathOf(home)),
    false,
    "no ledger entry claims a study it did not write",
  );
});

/* ---------------------------------------------------------------------------------- a full apply */

test("backupLiveDb narrows the umask for the VACUUM itself, so SQLite creates the file 0600", async () => {
  // The window a chmod alone leaves open is the one this reads: the file's mode AT THE MOMENT SQLite creates
  // it, before the chmod runs. A pre-existing 0775 `backups` (mkdir never changes an existing directory) and
  // umask 0002 is exactly what a real install looks like.
  const home = await makeHome();
  const backupsDir = join(home, "backups");
  mkdirSync(backupsDir, { mode: 0o775 });
  chmodSync(backupsDir, 0o775); // mkdir's mode is filtered by the process umask at creation time
  const at = new Date("2026-12-04T22:34:32.123Z");
  const dest = backupPathOf(home, at);
  const raw = new Database(liveFile(home));
  let asCreated = null;
  const client = {
    async executeMultiple(sql) {
      raw.exec(sql);
      asCreated = statSync(dest).mode & 0o777;
    },
  };
  const beforeUmask = process.umask(0o002);
  let path = "";
  let afterUmask = null;
  try {
    path = await backupLiveDb(client, home, { now: at });
    afterUmask = process.umask();
  } finally {
    process.umask(beforeUmask);
    raw.close();
  }

  assert.equal(path, dest);
  assert.equal(asCreated, 0o600, "the copy is 0600 from the moment SQLite creates it, not only after the chmod");
  assert.equal(afterUmask, 0o002, "and the umask the caller had is put back");
  assert.equal(statSync(dest).mode & 0o777, 0o600, "the chmod stays as the second safeguard");
  assert.equal(statSync(backupsDir).mode & 0o777, 0o775, "the directory's own mode is left alone");
  assert.equal(rows(dest, "SELECT COUNT(*) AS n FROM reports")[0].n, 0, "and it is a real copy of the live database");
});

test("a backup into a 0775 backups directory is still 0600, and the umask is put back", async () => {
  // SQLite creates the backup under the PROCESS umask, and `mkdir` never changes an existing directory's
  // mode, so a real install's 0775 `backups` would make a full copy of crow.db 0664 for a moment. The apply
  // narrows the umask around the VACUUM; this precreates the permissive directory and runs under 0002.
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const backupsDir = join(home, "backups");
  mkdirSync(backupsDir, { mode: 0o775 });
  chmodSync(backupsDir, 0o775); // mkdir's mode is filtered by the process umask at creation time
  const beforeUmask = process.umask(0o002);
  let afterUmask = null;
  let run;
  try {
    run = await runCli(applyArgs(digest), { home });
    afterUmask = process.umask();
  } finally {
    process.umask(beforeUmask);
  }

  assert.equal(run.code, 0, run.stderr);
  assert.equal(afterUmask, 0o002, "the process umask is exactly what it was before the run");
  assert.equal(statSync(backupsDir).mode & 0o777, 0o775, "the directory's own mode is left alone");
  const backups = readdirSync(backupsDir);
  assert.equal(backups.length, 1, "one backup was taken");
  assert.equal(
    statSync(join(backupsDir, backups[0])).mode & 0o777,
    0o600,
    "the backup is 0600, never the 0664 an un-narrowed umask would make it",
  );
  assert.equal(reportRows(liveFile(home)).length, STUDIES.length, "and the run went through");
});

test("a backups directory that is a symlink, or is not ours, refuses before the backup is taken", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const before = dumpLegacy(liveFile(home));
  // The link points at a real, writable directory this test owns: a copy would really land there.
  const linked = join(scratch(), "linked-backups");
  mkdirSync(linked, { mode: 0o700 });
  symlinkSync(linked, join(home, "backups"));

  const refusedLink = await runCli(applyArgs(digest), { home });
  assert.equal(refusedLink.code, 1);
  assert.match(refusedLink.stderr, /is a symlink/);
  assert.match(refusedLink.stderr, /Nothing was written/);
  assert.deepEqual(readdirSync(linked), [], "nothing was written through the link");
  assert.equal(reportRows(liveFile(home)).length, 0, "and no dashboard was created");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false);
  assert.equal(dumpLegacy(liveFile(home)), before);

  // A directory owned by another uid is refused too. This box cannot hand a directory to another user, so
  // the uid the check reads stands in for that other owner (restored in `finally`, whatever happens).
  rmSync(join(home, "backups"));
  mkdirSync(join(home, "backups"), { mode: 0o700 });
  if (typeof process.getuid === "function") {
    const realGetuid = process.getuid;
    const ourUid = realGetuid();
    let foreign;
    try {
      process.getuid = () => ourUid + 1;
      foreign = await runCli(applyArgs(digest), { home });
    } finally {
      process.getuid = realGetuid;
    }
    assert.equal(process.getuid, realGetuid, "the uid reader is put back");
    assert.equal(foreign.code, 1);
    assert.match(foreign.stderr, /is not owned by this instance's own user/);
    assert.match(foreign.stderr, /Nothing was written/);
    assert.deepEqual(readdirSync(join(home, "backups")), [], "no backup was written into it");
    assert.equal(reportRows(liveFile(home)).length, 0);
    assert.equal(dumpLegacy(liveFile(home)), before);
  }
});

test("a full apply writes draft dashboards under the owner seal, a 0600 backup and the ledger", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);
  const before = dumpLegacy(target);
  let atFirstWrite = "";

  const run = await runCli(applyArgs(digest), {
    home,
    hooks: (stdout) => ({ beforeFirstWrite() { atFirstWrite = stdout.text(); } }),
  });
  assert.equal(run.code, 0, run.stderr);

  // 5. The plan is printed BEFORE the first write, study by study, with its block list.
  assert.match(atFirstWrite, /Study 1: "Tea exports"/);
  assert.match(atFirstWrite, /s11_text/);
  assert.match(atFirstWrite, /s12_chart/);
  assert.equal(/dashboard rpt-/.test(atFirstWrite), false, "nothing was written yet when the plan was printed");

  // 4. The backup: a 0600 file carrying the old rows, named with a UTC stamp.
  const backups = readdirSync(join(home, "backups"));
  assert.equal(backups.length, 1, "one backup, before the first write");
  assert.match(backups[0], /^crow\.db\.case-study-conversion\.\d{8}T\d{9}Z$/);
  const backupFile = join(home, "backups", backups[0]);
  assert.equal(statSync(backupFile).mode & 0o777, 0o600, "the backup is 0600");
  assert.equal(
    rows(backupFile, "SELECT COUNT(*) AS n FROM data_case_studies")[0].n,
    STUDIES.length,
    "the backup really holds the old rows",
  );

  // 7. One DRAFT dashboard per study, born in dashboard mode, with no bot.
  const reports = reportRows(target);
  assert.equal(reports.length, STUDIES.length, "one dashboard per study");
  for (const report of reports) {
    assert.equal(report.delivery_mode, "dashboard");
    assert.equal(report.status, "draft");
    assert.equal(report.bot_id, null, "the bot-less owner path");
    assert.equal(report.owner, "owner");
    assert.equal(report.project_id, PROJECT);
    assert.equal(report.recipe_rev, 1);
    // NOTHING else: no schedule, no go-live seal, no delivery.
    assert.equal(report.schedule_id, null);
    assert.equal(report.live_seal, null);
    assert.equal(report.live_nonce, null);
    assert.equal(report.live_rev, null);
  }
  assert.deepEqual(reports.map((report) => report.title).sort(), STUDIES.map((study) => study.title).sort());
  assert.equal(rows(target, "SELECT COUNT(*) AS n FROM report_recipients")[0].n, 0);
  assert.equal(rows(target, "SELECT COUNT(*) AS n FROM report_runs")[0].n, 0);
  assert.equal(rows(target, "SELECT COUNT(*) AS n FROM schedules")[0].n, 0);

  // Each head revision carries a SEALED owner author proof: the verifier proves it, not the columns.
  const seed = seedOfHome(home);
  const raw = new Database(target, { readonly: true });
  try {
    const shim = asyncShim(raw);
    for (const report of reports) {
      const sealed = await ownerSealedRevisions(shim, seed, report.id, 1);
      assert.equal(sealed.has(1), true, `dashboard ${report.id} revision 1 is provably owner-written`);
    }
  } finally {
    raw.close();
  }

  // The recipe is the plan's own block list, and it passes the store's validation.
  const recipe = JSON.parse(reports[0].recipe_json);
  assert.deepEqual(recipe.blocks.map((block) => block.type).sort(), ["chart", "dataset", "text"]);

  // 7. The two old tables are byte-identical: apply never writes them.
  assert.equal(dumpLegacy(target), before);

  // 8. The ledger: one entry per study, 0600, beside the key.
  const ledgerPath = conversionLedgerPathOf(home);
  assert.equal(ledgerPath, join(home, "secrets", CONVERSION_LEDGER_FILENAME));
  assert.equal(statSync(ledgerPath).mode & 0o777, 0o600, "the ledger is 0600");
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o700, "and it sits in the 0700 secrets dir");
  const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  assert.equal(ledger.v, 1);
  assert.deepEqual(Object.keys(ledger.studies).sort(), STUDIES.map((study) => String(study.id)).sort());
  assert.equal(parseConversionLedger(ledger).state.studies.size, STUDIES.length);
  for (const study of STUDIES) {
    const entry = ledger.studies[String(study.id)];
    assert.equal(entry.studyId, study.id);
    assert.match(entry.reportId, /^rpt-[0-9a-f]{16}$/);
    assert.equal(entry.rev, 1);
    assert.equal(Number.isFinite(Date.parse(entry.convertedAt)), true);
    const report = reports.find((row) => row.id === entry.reportId);
    assert.ok(report, "the ledger names a dashboard that really exists");
    assert.equal(report.title, study.title);
  }
  assert.match(run.stdout, /Converted 3 case studies into draft dashboards\./);
});

/* -------------------------------------------------------------------------- the ledger's rules */

test("a recipe save that fails after the draft exists stops the run and names the draft to delete", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);
  // The injection is the database's own: the save's revision INSERT is aborted for study 2's dashboard only,
  // so `createReport` really succeeds and `ownerSaveRecipe` really throws (nothing is mocked in the module).
  exec(target, `CREATE TRIGGER refuse_study_2_save BEFORE INSERT ON report_recipe_revisions
    WHEN NEW.report_id IN (SELECT id FROM reports WHERE title = 'Bond elections')
    BEGIN SELECT RAISE(ABORT, 'injected save failure for study 2'); END`);

  const run = await runCli(applyArgs(digest), { home });

  // It STOPS: non-zero, with ONE line naming the study and the draft the operator has to delete.
  assert.equal(run.code, 1);
  const named = run.stderr.match(/draft (rpt-[0-9a-f]{16}) for study 2 was created but its recipe was not saved/);
  assert.ok(named, `the stop line names the study and its draft: ${run.stderr}`);
  const draft = named[1];
  assert.match(
    run.stderr,
    /delete that draft from the dashboard, then re-run/,
    "and says what to do about it",
  );

  // Study 1 was converted and ledgered BEFORE the failure; study 2's draft exists but is not claimed by the
  // ledger, and study 3 was never started.
  const ledger = JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
  assert.deepEqual(Object.keys(ledger.studies), ["1"], "the ledger claims only the study that finished");
  const rowsAfter = reportRows(target);
  assert.equal(rowsAfter.length, 2, "study 1's dashboard and study 2's empty draft, and nothing else");
  assert.deepEqual(rowsAfter.map((row) => row.title).sort(), ["Bond elections", "Tea exports"]);
  const draftRow = rowsAfter.find((row) => row.id === draft);
  assert.ok(draftRow, "the named draft really is a row");
  assert.equal(draftRow.title, "Bond elections");
  assert.equal(draftRow.status, "draft");
  assert.equal(draftRow.recipe_rev, 0, "no revision was saved: the draft is empty");
  assert.equal(
    rowsAfter.some((row) => row.title === "Bus routes"),
    false,
    "no further study was started behind the orphan draft",
  );
  assert.match(run.stdout, /study 1 "Tea exports": dashboard rpt-/, "study 1 was written in full");
  assert.equal(/study 3 "Bus routes": dashboard/.test(run.stdout), false, "study 3 was never written");
  assert.equal(
    run.stdout.includes("Converted 1 case study into draft dashboards."),
    false,
    "the run stops instead of printing a conversion summary",
  );
  assert.equal(readdirSync(join(home, "backups")).length, 1, "the backup it took is still there for the operator");
});

test("a re-run skips every converted study and writes nothing", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);
  const first = await runCli(applyArgs(digest), { home });
  assert.equal(first.code, 0, first.stderr);
  const reportsAfterFirst = reportRows(target);
  const ledgerAfterFirst = readFileSync(conversionLedgerPathOf(home));

  const second = await runCli(applyArgs(digest), { home });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(reportRows(target).length, reportsAfterFirst.length, "no dashboard was created twice");
  assert.deepEqual(readFileSync(conversionLedgerPathOf(home)), ledgerAfterFirst, "the ledger did not change");
  assert.equal(readdirSync(join(home, "backups")).length, 1, "a run with nothing to write takes no backup");
  assert.match(second.stdout, /already converted/);
});

test("a run interrupted after study 2 resumes and creates only the rest, with no duplicates", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);

  const interrupted = await runCli(applyArgs(digest), {
    home,
    hooks: () => ({
      afterStudy({ studyId }) {
        if (studyId === 2) throw new Error("simulated crash after study 2");
      },
    }),
  });
  assert.equal(interrupted.code, 1);
  assert.match(interrupted.stderr, /stopped: simulated crash after study 2/);
  const afterCrash = reportRows(target);
  assert.equal(afterCrash.length, 2, "the first two studies really landed");
  const ledgerAfterCrash = JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
  assert.deepEqual(Object.keys(ledgerAfterCrash.studies).sort(), ["1", "2"]);

  const resumed = await runCli(applyArgs(digest), { home });
  assert.equal(resumed.code, 0, resumed.stderr);
  const final = reportRows(target);
  assert.equal(final.length, 3, "the third study was created, and nothing else");
  const ledgerFinal = JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
  assert.equal(Object.keys(ledgerFinal.studies).length, 3);
  // The two studies the first run converted are the SAME dashboards: a resume never duplicates a study.
  for (const studyId of ["1", "2"]) {
    assert.equal(ledgerFinal.studies[studyId].reportId, ledgerAfterCrash.studies[studyId].reportId);
  }
  const reportIds = final.map((row) => row.id);
  assert.equal(new Set(reportIds).size, reportIds.length);
});

test("a ledgered dashboard that was deleted refuses the run instead of being recreated", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const target = liveFile(home);
  const first = await runCli(applyArgs(digest), { home });
  assert.equal(first.code, 0, first.stderr);
  const ledger = JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
  const gone = ledger.studies["2"].reportId;
  exec(target, "DELETE FROM reports WHERE id = ?", [gone]);

  const second = await runCli(applyArgs(digest), { home });
  assert.equal(second.code, 1);
  assert.match(second.stderr, /no longer exists/);
  assert.ok(second.stderr.includes(gone), "the refusal names the dashboard the ledger expects");
  assert.equal(reportRows(target).length, 2, "nothing was recreated");
  assert.equal(readdirSync(join(home, "backups")).length, 1, "the refusal took no backup");
});

/* ------------------------------------------------------------------------------- the run lock */

test("a second apply refuses while one holds the run lock, before the backup and any write", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const lockPath = runLockPathOf(home);
  let nested = null;

  const run = await runCli(applyArgs(digest), {
    home,
    hooks: () => ({
      beforeFirstWrite() {
        // A second apply starts while this one is inside its lock (its own plan, its own backup, its writes).
        nested = runCli(applyArgs(digest), { home });
      },
    }),
  });
  const second = await nested;

  assert.equal(run.code, 0, run.stderr);
  assert.equal(second.code, 1, "the second apply is refused");
  assert.match(second.stderr, /another conversion run holds/);
  assert.ok(second.stderr.includes(lockPath), "the refusal names the lock file");
  assert.match(second.stderr, /Nothing was written/);
  assert.equal(second.stdout.includes("Backup of the live database"), false, "no backup was taken twice");
  assert.equal(second.stdout.includes("rpt-"), false, "and nothing of its own was printed as written");
  assert.equal(reportRows(liveFile(home)).length, STUDIES.length, "only the first run's dashboards exist");
  assert.equal(readdirSync(join(home, "backups")).length, 1, "only the first run backed the database up");
  assert.equal(existsSync(lockPath), false, "the lock is released when the run that held it ends");
});

test("a stale run lock from a dead pid is reported, not taken over, and names the file", async () => {
  const home = await makeHome();
  const digest = await planDigestOf(home);
  const lockPath = runLockPathOf(home);
  assert.equal(lockPath, `${conversionLedgerPathOf(home)}.run.lock`);
  // Beyond this box's pid range, so process.kill(pid, 0) answers ESRCH: no such process, i.e. a dead run.
  const deadPid = 2147483647;
  const lockBody = `${JSON.stringify({ v: 1, pid: deadPid, at: "2026-01-01T00:00:00.000Z" })}\n`;
  writeFileSync(lockPath, lockBody, { mode: 0o600 });
  const before = dumpLegacy(liveFile(home));

  const refused = await runCli(applyArgs(digest), { home });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /STALE conversion run lock/);
  assert.ok(refused.stderr.includes(lockPath), "the refusal names the file to remove");
  assert.ok(refused.stderr.includes(String(deadPid)), "and the pid that left it");
  assert.match(refused.stderr, /Nothing was written/);
  assert.equal(readFileSync(lockPath, "utf8"), lockBody, "the stale lock is left exactly as it was");
  assert.equal(reportRows(liveFile(home)).length, 0);
  assert.equal(existsSync(join(home, "backups")), false, "a stale lock refuses before the backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false);
  assert.equal(dumpLegacy(liveFile(home)), before);

  // The operator removes it (having checked nothing is running), and the run goes through.
  rmSync(lockPath);
  const ok = await runCli(applyArgs(digest), { home });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(reportRows(liveFile(home)).length, STUDIES.length);
  assert.equal(existsSync(lockPath), false);
});

/* ---------------------------------------------------------------------------- the target itself */

test("liveTargetOf pins $CROW_HOME/data/crow.db and refuses anything else", async () => {
  const home = await makeHome();
  const target = liveTargetOf(home);
  assert.equal(target.path, join(realpathSync(home), "data", "crow.db"));
  assert.match(target.identity, /^\d+:\d+$/);

  // A crow.db that is a symlink to another file is not this instance's own database.
  const moved = join(scratch(), "elsewhere.db");
  copyFileSync(liveFile(home), moved);
  rmSync(liveFile(home));
  symlinkSync(moved, liveFile(home));
  assert.throws(() => liveTargetOf(home), { code: "target_not_own_db" });

  // An unset home is refused rather than guessed.
  assert.throws(() => liveTargetOf(""), { code: "crow_home_unset" });
  assert.throws(() => liveTargetOf(undefined), { code: "crow_home_unset" });
});

/* --------------------------------------------------------------------------------- bot surface */

test("no bot surface names the conversion script", async () => {
  const repo = new URL("..", import.meta.url);
  const registry = readFileSync(new URL("scripts/server-registry.js", repo), "utf8");
  assert.equal(registry.includes("convert-case-studies"), false, "no MCP registry entry names it");

  for (const name of readdirSync(new URL("bundles", repo))) {
    const manifest = new URL(`bundles/${name}/manifest.json`, repo);
    let text = "";
    try { text = readFileSync(manifest, "utf8"); } catch { continue; }
    assert.equal(text.includes("convert-case-studies"), false, `bundle ${name} does not name it`);
  }

  const walk = (relative) => {
    for (const entry of readdirSync(new URL(relative, repo), { withFileTypes: true })) {
      const child = posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else assert.equal(
        readFileSync(new URL(child, repo), "utf8").includes("convert-case-studies"),
        false,
        `${child} does not name it`,
      );
    }
  };
  walk("scripts/pi-bots");
});

/* ---------------------------------------------------- one SQLite build, one client (the apply path) */

/** Every module specifier a source IMPORTS (statically or with a literal dynamic `import()`). */
function importSpecifiersOf(source) {
  const out = [];
  for (const match of source.matchAll(/\bfrom\s*["']([^"']+)["']/g)) out.push(match[1]);
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) out.push(match[1]);
  return out;
}

test("the apply path loads no second SQLite library (better-sqlite3 / node:sqlite)", () => {
  const repo = new URL("..", import.meta.url);
  const entry = "scripts/data-dashboard/apply-case-studies.mjs";
  const dryRunModule = "scripts/data-dashboard/convert-case-studies.mjs";
  const seen = new Set();
  const queue = [entry];
  const edges = [];
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const source = readFileSync(new URL(rel, repo), "utf8");
    // The dry run's read-only handle is the one lazy `require` in this script, pinned by the next test.
    // Nothing else on the apply path may name another SQLite build at all.
    if (rel !== dryRunModule) {
      assert.equal(source.includes("better-sqlite3"), false, `${rel} must not name better-sqlite3`);
    }
    for (const spec of importSpecifiersOf(source)) {
      if (spec.startsWith("node:")) {
        assert.notEqual(spec, "node:sqlite", `${rel} must not import node:sqlite`);
        continue;
      }
      assert.notEqual(spec, "better-sqlite3", `${rel} must not import better-sqlite3`);
      if (!spec.startsWith(".")) continue; // a bare package name: nothing on the apply path may need one
      const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
      edges.push({ from: rel, to: resolved });
      // The ONE client is `servers/db.js`: the walk stops there. `scripts/` is the apply path's own code.
      if (resolved === "servers/db.js") continue;
      if (resolved.startsWith("scripts/")) queue.push(resolved);
    }
  }
  // The apply path really does go through the shared client, with the dry run's block builder on it.
  assert.ok(edges.some((edge) => edge.to === "servers/db.js"), "apply opens the database with createDbClient");
  assert.ok(seen.has(dryRunModule), "the same block builder is on the path");
});

test("the read-only handles load the SAME SQLite package file servers/db.js resolves", () => {
  const fromDb = createRequire(new URL("../servers/db.js", import.meta.url));
  const resolved = readOnlyDatabasePath();
  assert.equal(
    resolved,
    fromDb.resolve("better-sqlite3"),
    "one build: the apply's own client and its read-only handles are the same package file",
  );
  assert.equal(resolved.startsWith("/"), true, "an absolute path");
  assert.equal(existsSync(resolved), true, "a file that is really there");
});

test("the dry run's read-only handle is the only better-sqlite3 in the script, and it is lazy", () => {
  const source = readFileSync(
    new URL("../scripts/data-dashboard/convert-case-studies.mjs", import.meta.url), "utf8",
  );
  assert.equal(/^\s*import\s[^;]*from\s*["']better-sqlite3["']/m.test(source), false, "no static import");
  assert.equal(source.includes("node:sqlite"), false);
  assert.equal((source.match(/requireHere\(\s*["']better-sqlite3["']\s*\)/g) || []).length, 1,
    "one lazy require, inside the read-only loader");
  // The loader is based on `servers/db.js`'s URL, so it is the build that client resolves.
  assert.match(source, /createRequire\(new URL\("\.\.\/\.\.\/servers\/db\.js"/);
  // Every read-only handle is made through one helper: no `new Database(...)` anywhere in the script.
  assert.equal(/new Database\(/.test(source), false);
  assert.equal((source.match(/new \(readOnlyDatabase\(\)\)\(/g) || []).length, 1,
    "one place opens a read-only handle, through the lazy loader");
});