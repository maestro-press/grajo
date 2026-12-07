// Three things the case-study conversion had never been tested for, all found on a live run (2026-12-05):
//
//   1. THE CLI DEADLOCK. `convert-case-studies --apply` lazy-imports `apply-case-studies.mjs`, which statically
//      imports `convert-case-studies.mjs` back. With `await main()` under the CLI guard the two modules waited
//      on each other, Node printed "Warning: Detected unsettled top-level await" and exited 13 having done
//      nothing. Every test missed it because they import the module and call `main()` directly, so this file
//      runs the script as a CHILD PROCESS the way an operator does.
//
//   2. A STUDY OVER THE DASHBOARD BLOCK LIMIT. A recipe with more than `MAX_RECIPE_BLOCKS` (60) blocks is
//      refused at save (`bad_recipe: too_many_blocks`), and the converter never checked it: a live apply
//      created a draft row, then the recipe save was refused and the run stopped half way. Round 1 made such
//      a study visible in the dry run and refused by `--apply` before the backup and the first write.
//
//   3. ROUND 2: SUCH A STUDY IS NOW SPLIT, NOT REFUSED (the owner's decision, 2026-12-05). A study whose
//      block list is over the limit becomes SEVERAL draft dashboards, "Part 1", "Part 2", …, cut ONLY at
//      section boundaries, each part holding at most the limit (the live case: an 81-block chapter became two
//      drafts). `--apply` still refuses, before ANY write, a study that cannot be split: one SECTION alone
//      over the limit, or a block whose settings name a block id that landed in ANOTHER part (a silently
//      broken dashboard is never written). Round 1's "study over the limit is refused" tests below now pin
//      the split instead; the refusal tests pin the not-convertible cases.
//
//   4. ROUND 3: THE PLAN DIGEST COVERS A SPLIT STUDY'S PARTS. The digest is the owner's approval of what gets
//      written, so a study that is written as several dashboards hashes which sections land in which part and
//      what each part is called. A digest from before the split (the same plan with its `parts` removed) is a
//      mismatch at apply, and a changed cut or a renamed part is a different digest. A study with no parts
//      hashes exactly as it always did (round 1's pinned digest below is unchanged).
//
// EVERY test here builds a FAKE `CROW_HOME` in a temp dir (`<home>/data/crow.db` + `<home>/secrets/…`) and
// points `process.env.CROW_HOME` at it for the length of one run (or hands it to a child process), exactly as
// tests/data-dashboard-convert-apply.test.js does. No test ever opens a real `~/.crow*` file, and the fake
// home's directory name is not a `.crow*` home. The dry-run helpers inject the live-database guard's own list
// (`livePaths: []`), so the guard never looks at a real home either.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";
import { MAX_RECIPE_BLOCKS } from "../servers/gateway/reports/store.js";
import { ownerSealedRevisions } from "../servers/gateway/reports/revision-author.js";
import {
  buildPlan, formatReport, main, planDigest, planStudyParts, sectionGroupsOf,
} from "../scripts/data-dashboard/convert-case-studies.mjs";
import { conversionLedgerPathOf } from "../scripts/data-dashboard/apply-case-studies.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
});

const DATASET = "tea_data.db";
const PROJECT = 7;
const SCRIPT = fileURLToPath(new URL("../scripts/data-dashboard/convert-case-studies.mjs", import.meta.url));

/** A directory this test owns, removed afterwards. Never named like a real `.crow*` home. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crow-case-study-cli-cap-"));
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

/** The real reports schema plus the bundle's own case-study tables — the old rows are READ only. */
async function makeSchema(raw) {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS project_spaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, name TEXT, workspace_dir TEXT,
      status TEXT DEFAULT 'active'
    );
    CREATE TABLE IF NOT EXISTS data_backends (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, name TEXT, status TEXT
    );
    CREATE TABLE IF NOT EXISTS blog_posts (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT);
    CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
  `);
  raw.exec(REPORTS_DDL);
  raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
  raw.exec(REPORTS_RUNS_DDL);
  raw.exec(REPORTS_SEND_DDL);
  await initDataDashboardTables(asyncShim(raw));
}

/**
 * One study whose `blockCount` text sections become exactly `blockCount` text blocks (one text section is one
 * `text` present block), so a study's block count is its section count.
 */
function textStudy({ id, title, blockCount, firstSectionId }) {
  return {
    id,
    title,
    sections: Array.from({ length: blockCount }, (_, index) => ({
      id: firstSectionId + index,
      sort_order: index + 1,
      section_type: "text",
      title: `${title} section ${index + 1}`,
      content: "A paragraph.",
    })),
  };
}

/** Write a database file carrying `studies`, one project row and the reports schema. */
async function makeDatabase(file, studies) {
  const raw = new Database(file);
  try {
    await makeSchema(raw);
    raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
    const study = raw.prepare("INSERT INTO data_case_studies (id, project_id, title) VALUES (?, ?, ?)");
    // One row per section, exactly as the fixture describes it: a `text` section unless the row names its own
    // type, so a chart (two blocks) or a tea map (three blocks) can be built beside a plain text one block.
    const section = raw.prepare(`INSERT INTO data_case_study_sections
        (id, case_study_id, section_type, sort_order, title, content, sql, config, caption)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const entry of studies) {
      study.run(entry.id, PROJECT, entry.title);
      for (const row of entry.sections) {
        section.run(
          row.id,
          entry.id,
          row.section_type ?? "text",
          row.sort_order,
          row.title ?? null,
          row.content ?? null,
          row.sql ?? null,
          row.config == null ? null : (typeof row.config === "string" ? row.config : JSON.stringify(row.config)),
          row.caption ?? null,
        );
      }
    }
  } finally {
    raw.close();
  }
}

/** A fake backup database (a dry run's `--db`). */
async function makeBackup(studies) {
  const file = join(scratch(), "backup.db");
  await makeDatabase(file, studies);
  return file;
}

/**
 * A fake Crow home: `<home>/data/crow.db` carrying the reports schema, one project and `studies`, plus a
 * keychain key in `<home>/secrets/` so an owner save can be sealed (never exercised by a refusal).
 */
async function makeHome({ studies }) {
  const home = scratch();
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, "secrets", "keychain.key"),
    `${JSON.stringify({ v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") })}\n`,
    { mode: 0o600 },
  );
  await makeDatabase(join(home, "data", "crow.db"), studies);
  return home;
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

/** Write through this file's own raw handle (the test's fixture edits, never the product's code). */
function exec(file, sql, args = []) {
  const raw = new Database(file);
  try {
    return raw.prepare(sql).run(...args);
  } finally {
    raw.close();
  }
}

/** The live database file of one fake home. */
const liveFile = (home) => join(home, "data", "crow.db");
const reportCount = (home) => Number(rows(liveFile(home), "SELECT COUNT(*) AS n FROM reports")[0].n);

/** The keychain seed a fake home holds (what the owner's seal is verified against). */
function seedOfHome(home) {
  const doc = JSON.parse(readFileSync(join(home, "secrets", "keychain.key"), "utf8"));
  return Buffer.from(String(doc.key), "base64");
}

/** A text sink that also answers what has been written so far. */
function capture() {
  let text = "";
  return {
    stream: { write: (chunk) => { text += chunk; return true; } },
    text: () => text,
  };
}

/** Run the CLI in THIS process with `CROW_HOME` pointed at `home` for the length of the run. */
async function runCli(argv, { home } = {}) {
  const stdout = capture();
  const stderr = capture();
  const previous = process.env.CROW_HOME;
  if (home === null) delete process.env.CROW_HOME;
  else process.env.CROW_HOME = home;
  try {
    // `livePaths: []` replaces the guard's own discovery, so a dry run never stats a real home.
    const code = await main({ argv, stdout: stdout.stream, stderr: stderr.stream, livePaths: [] });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    if (previous === undefined) delete process.env.CROW_HOME;
    else process.env.CROW_HOME = previous;
  }
}

/**
 * Run the script as a CHILD PROCESS, the way an operator does: `node scripts/.../convert-case-studies.mjs …`,
 * with `CROW_HOME` in the environment and a hard timeout (a deadlocked run never ends on its own).
 */
function runChild(argv, { home, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...argv], {
      env: { ...process.env, CROW_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, timeout);
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (failure) => { clearTimeout(timer); reject(failure); });
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

/**
 * The plan digest a DRY RUN prints for a home's own data: the home's crow.db is copied and read as `--db`
 * (read only), which is exactly what the owner reviews.
 */
async function planDigestOf(home) {
  const copy = join(scratch(), "backup.db");
  copyFileSync(liveFile(home), copy);
  const jsonPath = join(scratch(), "plan.json");
  const run = await runCli(["--db", copy, "--database", DATASET, "--json", jsonPath], { home });
  assert.equal(run.code, 0, run.stderr);
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.match(plan.digest, /^[0-9a-f]{64}$/, "the plan carries its digest");
  assert.match(run.stdout, new RegExp(`Plan digest: ${plan.digest}`), "and the run prints it");
  return plan.digest;
}

/** The apply's argument line, carrying the plan digest the owner reviewed. */
const applyArgs = (digest) => [
  "--database", DATASET, "--apply", "--i-have-kevins-signoff", "--plan-digest", digest,
];

/** One text section: it becomes exactly one text block. */
function textSection(id, order) {
  return { id, sort_order: order, section_type: "text", title: `Section ${id}`, content: "A paragraph." };
}

/** One chart section: a dataset block followed by a chart block (two blocks). */
function chartSection(id, order, { caption = null, config = {} } = {}) {
  return {
    id,
    sort_order: order,
    section_type: "chart",
    title: null,
    content: null,
    sql: "SELECT month, sales FROM monthly",
    config: JSON.stringify({ type: "bar", xCol: "month", yCol: "sales", ...config }),
    caption,
  };
}

/** One legacy tea-maps section: a heading, a dataset and a choropleth (three blocks). */
function mapSection(id, order) {
  return {
    id,
    sort_order: order,
    section_type: "map",
    title: null,
    content: null,
    sql: null,
    config: JSON.stringify({
      metric: "arc_factors", field: "arc_score", fieldLabel: "ARC score",
      boundarySet: "texas-school-districts",
    }),
  };
}

/**
 * The live case: a study of 81 blocks over sections of 1, 2 and 3 blocks (text, chart, tea map, repeating).
 * The greedy fill cuts it after exactly 60 blocks, so Part 1 is sections 1000–1029 and Part 2 is 1030–1039.
 */
function bigStudy({ id = 2, title = "Big chapter", firstSectionId = 1000 } = {}) {
  const sections = [];
  for (let index = 0; index < 40; index += 1) {
    const sectionId = firstSectionId + index;
    const size = index === 39 ? 3 : [1, 2, 3][index % 3];
    if (size === 1) sections.push(textSection(sectionId, index + 1));
    else if (size === 2) sections.push(chartSection(sectionId, index + 1));
    else sections.push(mapSection(sectionId, index + 1));
  }
  return { id, title, projectId: PROJECT, sections };
}

/**
 * A study that CANNOT be split: 58 text sections and a chart fill Part 1 to exactly 60 blocks, and Part 2's
 * chart carries a setting whose value is Part 1's dataset block id (`s2060_data`). Recipe blocks name each
 * other by id — `enrich_lookup`'s `source`, a chart's `dataFrom`, a spec's named dataset — so a name that
 * lands in another part is exactly what the split's own check must refuse.
 */
function crossPartStudy() {
  const sections = [];
  for (let index = 0; index < 58; index += 1) sections.push(textSection(2000 + index, index + 1));
  sections.push(chartSection(2060, 59));
  sections.push(chartSection(2070, 60, { caption: "s2060_data" }));
  return { id: 1, title: "Cross reference", projectId: PROJECT, sections };
}

/** The SPLIT header one split study carries in the report. */
const splitHeader = (parts) =>
  `  SPLIT into ${parts} dashboards (a dashboard holds at most ${MAX_RECIPE_BLOCKS} blocks):`;

/** One part's line in the report. */
const partLine = ({ part, title, first, last, blocks }) =>
  `    Part ${part}: "${title}", sections ${first}\u2013${last}, ${blocks} blocks`;

/** A ledger entry read back from a fake home's conversion ledger. */
function ledgerOf(home) {
  return JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
}

/** The same plan with every study's `parts` removed: exactly the plan the digest covered before round 3. */
function withoutParts(plan) {
  const copy = structuredClone(plan);
  for (const study of copy.studies) delete study.parts;
  return copy;
}

/**
 * The same plan, with one study's LAST Part 1 section moved to the start of Part 2: the same blocks in the same
 * study-level order, only a different cut. Part titles are left exactly as they were.
 */
function recutPlan(plan) {
  const copy = structuredClone(plan);
  const [first, second] = copy.studies[0].parts;
  const groups = sectionGroupsOf(first.blocks);
  const moved = groups[groups.length - 1].blocks;
  const movedIds = new Set(moved.map((block) => block.id));
  first.blocks = first.blocks.filter((block) => !movedIds.has(block.id));
  second.blocks = [...moved, ...second.blocks];
  return copy;
}

/* ---------------------------------------------------- 1. the CLI runs as a script, and does not deadlock */

test("the script runs as a child process: --apply refuses a wrong plan digest with exit 1, not a deadlock", async () => {
  // A fake home with a keychain key and a small study, exactly what an owner's install looks like.
  const home = await makeHome({ studies: [textStudy({ id: 1, title: "Tea exports", blockCount: 2, firstSectionId: 101 })] });
  const before = rows(liveFile(home), "SELECT * FROM data_case_studies ORDER BY id");

  const run = await runChild(
    ["--apply", "--database", DATASET, "--plan-digest", "0".repeat(64), "--i-have-kevins-signoff"],
    { home },
  );

  // THE DEADLOCK ITSELF: an `await main()` under the CLI guard left this module's evaluation pending while
  // apply-case-studies.mjs waited to import it, so Node printed its unsettled-top-level-await warning and
  // exited 13 having done nothing. The script now finishes evaluating and answers 1 like any other refusal.
  const output = `${run.stdout}\n${run.stderr}`;
  assert.equal(run.signal, null, `the run exited on its own (signal ${run.signal}): ${output}`);
  assert.equal(run.code, 1, `the refusal's own exit code, not Node's deadlock exit: ${output}`);
  assert.equal(output.includes("unsettled top-level await"), false, output);

  // The refusal the apply path prints today when the digest is not this run's plan: unchanged.
  assert.match(run.stderr, /is not the digest of the plan this run built/, run.stderr);
  assert.match(run.stderr, /Nothing was written/, run.stderr);

  // Nothing was written: no dashboard, no backup, and no ledger for a run that wrote nothing.
  assert.equal(reportCount(home), 0, "no reports row was created");
  assert.equal(existsSync(join(home, "backups")), false, "no backup was taken");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "no ledger file was created");
  assert.deepEqual(rows(liveFile(home), "SELECT * FROM data_case_studies ORDER BY id"), before);
});

/* --------------------------------- 2a. a study over the limit is SPLIT, and the dry run says so */

test("the dry run prints the SPLIT lines for a study over the limit, and the split counts", async () => {
  // Study 1 is exactly at the limit (never split), study 2 is one block over it (two dashboards).
  const atLimit = MAX_RECIPE_BLOCKS;
  const over = MAX_RECIPE_BLOCKS + 1;
  const file = await makeBackup([
    textStudy({ id: 1, title: "At the limit", blockCount: atLimit, firstSectionId: 1000 }),
    textStudy({ id: 2, title: "Over the limit", blockCount: over, firstSectionId: 2000 }),
  ]);
  const jsonPath = join(scratch(), "plan.json");

  const run = await runCli(["--db", file, "--database", DATASET, "--json", jsonPath]);
  assert.equal(run.code, 0, run.stderr);
  const report = run.stdout;

  // The block counts really are the study's sections: this is a limit test, not a coincidence.
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(plan.studies[0].blocks.length, atLimit);
  assert.equal(plan.studies[1].blocks.length, over);

  // The over-limit study carries its parts: 61 one-block sections are 60 and then 1, never a cut section.
  assert.equal(Object.hasOwn(plan.studies[0], "parts"), false, "exactly at the limit is not split");
  assert.deepEqual(plan.studies[1].parts.map((part) => part.blocks.length), [atLimit, over - atLimit]);

  // The SPLIT lines sit under the study's own listing, with each part's section range and block count.
  const study2 = report.slice(report.indexOf("Study 2:"));
  assert.equal(study2.includes(splitHeader(2)), true, `study 2's SPLIT header: ${report}`);
  assert.ok(study2.includes(partLine({
    part: 1, title: "Over the limit (Part 1)", first: 2000, last: 2059, blocks: atLimit,
  })), report);
  assert.ok(study2.includes(partLine({
    part: 2, title: "Over the limit (Part 2)", first: 2060, last: 2060, blocks: 1,
  })), report);
  // The study exactly at the limit is fine: no SPLIT lines at all.
  const study1 = report.slice(report.indexOf("Study 1:"), report.indexOf("Study 2:"));
  assert.equal(study1.includes("SPLIT into"), false, `exactly ${atLimit} blocks is not split`);

  // Exactly one study is split, and the summary says so after the existing totals line.
  assert.equal((report.match(/SPLIT into/g) || []).length, 1);
  assert.ok(report.includes(`Total blocks: ${atLimit + over}.`), "the existing totals line is still there");
  assert.ok(report.includes("Studies split into parts: 1 (2 dashboards)"), `the summary line: ${report}`);
  assert.ok(report.includes("Studies that cannot be converted: 0"), report);
  assert.equal(
    report.indexOf("Studies split into parts:"),
    report.lastIndexOf("Studies split into parts:"),
    "one summary line, printed after the totals",
  );
  assert.equal(/OVER THE LIMIT/.test(report), false, "round 1's per-study line is gone");
});

test("a plan with no study over the limit says so (0), and its digest is unchanged by the split lines", async () => {
  // A plan with no study over the limit must hash EXACTLY as it did before the limit lines existed: the lines
  // are the report's, and nothing was added to the plan (or to `planDigest`) for them.
  const studies = [
    {
      id: 1,
      title: "Tea exports",
      projectId: PROJECT,
      sections: [
        {
          id: 10, section_type: "text", sort_order: 1, title: "Intro",
          content: "Tea exports rose.", sql: null, config: null, caption: "Source: fixture",
        },
        {
          id: 11, section_type: "chart", sort_order: 2, title: null, content: null,
          sql: "SELECT month, sales FROM monthly",
          config: JSON.stringify({ type: "bar", xCol: "month", yCol: "sales" }), caption: null,
        },
      ],
    },
  ];
  const plan = buildPlan(studies, { database: DATASET });
  assert.equal(
    plan.digest,
    "61a708e0f9152bff72afedfb63488d2decef06d9bbb99c83dd5c9ee7d19b74f8",
    "this plan's digest, computed before this change, is unchanged",
  );
  // Nothing was added to a study's plan record for the limit lines.
  assert.deepEqual(
    Object.keys(plan.studies[0]).sort(),
    ["blocks", "id", "problems", "projectId", "sectionCount", "sections", "title"],
  );
  assert.equal(JSON.stringify(plan).includes("OVER THE LIMIT"), false);

  const report = formatReport(plan);
  assert.equal(report.includes("OVER THE LIMIT"), false);
  assert.equal(report.includes("SPLIT into"), false);
  assert.ok(report.includes("Studies split into parts: 0 (0 dashboards)"), report);
  assert.ok(report.includes("Studies that cannot be converted: 0"), report);

  // The same, through the CLI, on a backup that holds nothing over the limit.
  const file = await makeBackup([
    textStudy({ id: 1, title: "Small", blockCount: MAX_RECIPE_BLOCKS, firstSectionId: 100 }),
  ]);
  const run = await runCli(["--db", file, "--database", DATASET]);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.stdout.includes("Studies split into parts: 0 (0 dashboards)"), run.stdout);
});

/* ------------------------------ 2b. --apply SPLITS an over-limit study (round 1 refused it) */

test("apply splits a study over the dashboard limit into one draft per part, not a refusal", async () => {
  const home = await makeHome({
    studies: [textStudy({ id: 1, title: "Over the limit", blockCount: MAX_RECIPE_BLOCKS + 1, firstSectionId: 100 })],
  });
  const digest = await planDigestOf(home);

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(reportCount(home), 2, "one draft dashboard per part");
  assert.ok(
    run.stdout.includes('study 1 part 1 "Over the limit (Part 1)": dashboard rpt-'),
    `part 1 was written with its own title: ${run.stdout}`,
  );
  assert.ok(run.stdout.includes('study 1 part 2 "Over the limit (Part 2)": dashboard rpt-'), run.stdout);
  const titles = rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title);
  assert.deepEqual(titles, ["Over the limit (Part 1)", "Over the limit (Part 2)"]);

  // One ledger entry per part, and no entry under the study's own (unsplit) key.
  const ledger = ledgerOf(home);
  assert.deepEqual(Object.keys(ledger.studies).sort(), ["1#1", "1#2"]);
  assert.equal(ledger.studies["1#1"].part, 1);
  assert.equal(ledger.studies["1#2"].part, 2);
  assert.equal(ledger.studies["1#1"].studyId, 1);
  assert.equal(readdirSync(join(home, "backups")).length, 1, "the split run takes its one backup");
});

test("an over-limit SECOND study splits too, and the first study is written exactly once", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 1, title: "Fine", blockCount: 2, firstSectionId: 100 }),
      textStudy({ id: 2, title: "Too big", blockCount: MAX_RECIPE_BLOCKS + 1, firstSectionId: 200 }),
    ],
  });
  const digest = await planDigestOf(home);

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(reportCount(home), 3, "study 1 plus study 2's two parts");
  assert.deepEqual(Object.keys(ledgerOf(home).studies), ["1", "2#1", "2#2"]);
  assert.ok(run.stdout.includes('study 1 "Fine": dashboard rpt-'), run.stdout);
  assert.ok(run.stdout.includes('study 2 part 1 "Too big (Part 1)": dashboard rpt-'), run.stdout);
  assert.ok(run.stdout.includes('study 2 part 2 "Too big (Part 2)": dashboard rpt-'), run.stdout);
});

test("a study the ledger already records as done is skipped, never judged against the limit", async () => {
  // The ledger decides what this run would write: a done study is skipped exactly as before, so an
  // over-limit recipe that is ALREADY a dashboard is not a reason to refuse a run with nothing to do.
  const home = await makeHome({
    studies: [textStudy({ id: 1, title: "Already done", blockCount: MAX_RECIPE_BLOCKS + 1, firstSectionId: 100 })],
  });
  const digest = await planDigestOf(home);
  const reportId = "rpt-0123456789abcdef";
  exec(
    liveFile(home),
    `INSERT INTO reports (id, project_id, owner, bot_id, title, status, delivery_mode, recipe_rev, created_at, updated_at)
     VALUES (?, ?, 'owner', NULL, 'Already done', 'draft', 'dashboard', 1, ?, ?)`,
    [reportId, PROJECT, Date.now(), Date.now()],
  );
  writeFileSync(
    conversionLedgerPathOf(home),
    `${JSON.stringify({
      v: 1,
      studies: { 1: { studyId: 1, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z" } },
    })}\n`,
    { mode: 0o600 },
  );

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(/cannot be split/.test(run.stderr), false, "the done study was not judged");
  assert.match(run.stdout, /already converted/, run.stdout);
  assert.equal(reportCount(home), 1, "nothing was written: the only study was already done");
  assert.equal(existsSync(join(home, "backups")), false, "a run with nothing to write takes no backup");
  const ledger = JSON.parse(readFileSync(conversionLedgerPathOf(home), "utf8"));
  assert.deepEqual(Object.keys(ledger.studies), ["1"], "the ledger is unchanged");
});

/* =========================== ROUND 2: a study over the limit is SPLIT into parts =========================== */

test("an 81-block study over sections of 1, 2 and 3 blocks splits into two parts, cut only at a boundary", () => {
  const plan = buildPlan([bigStudy()], { database: DATASET });
  const study = plan.studies[0];

  // The live case: 81 blocks, so the greedy fill gives Part 1 exactly 60 blocks and Part 2 the other 21.
  assert.equal(study.blocks.length, 81);
  assert.deepEqual(study.parts.map((part) => part.blocks.length), [60, 21]);
  assert.deepEqual(study.parts.map((part) => part.part), [1, 2]);
  assert.deepEqual(study.parts.map((part) => part.title), ["Big chapter (Part 1)", "Big chapter (Part 2)"]);
  for (const part of study.parts) assert.ok(part.blocks.length <= MAX_RECIPE_BLOCKS, `${part.part} is within the limit`);

  // The parts are the plan's own block list, in order, and nothing is lost or repeated.
  assert.deepEqual(study.parts.flatMap((part) => part.blocks), study.blocks);

  // No section is cut: each part's section ids are a contiguous run of the study's plan order, and every
  // section's blocks stay together inside one part.
  const sectionIds = study.sections.map((section) => section.id);
  const partSectionIds = study.parts.map((part) => [...new Set(part.blocks.map((block) => block.sectionId))]);
  assert.deepEqual(partSectionIds[0], sectionIds.slice(0, partSectionIds[0].length));
  assert.deepEqual(partSectionIds[1], sectionIds.slice(partSectionIds[0].length));
  assert.equal(partSectionIds[0].length + partSectionIds[1].length, sectionIds.length, "every section is in one part");
  assert.equal(new Set(partSectionIds.flat()).size, sectionIds.length, "no section appears in two parts");
  // The blocks of every section really are the section's own plan block list, unchanged.
  for (const record of study.sections) {
    const inParts = study.parts.flatMap((part) => part.blocks).filter((block) => block.sectionId === record.id);
    assert.deepEqual(inParts.map((block) => block.id), record.blockIds);
  }

  // The report: the SPLIT header, one line per part, and the two summary lines.
  const report = formatReport(plan);
  assert.ok(report.includes(splitHeader(2)), report);
  assert.ok(report.includes(partLine({
    part: 1, title: "Big chapter (Part 1)", first: 1000, last: 1029, blocks: 60,
  })), report);
  assert.ok(report.includes(partLine({
    part: 2, title: "Big chapter (Part 2)", first: 1030, last: 1039, blocks: 21,
  })), report);
  assert.ok(report.includes("Studies split into parts: 1 (2 dashboards)"), report);
  assert.ok(report.includes("Studies that cannot be converted: 0"), report);
});

test("a study of exactly 60 blocks is not split and keeps the round-1 plan shape", () => {
  const plan = buildPlan([
    textStudy({ id: 4, title: "At the limit", blockCount: MAX_RECIPE_BLOCKS, firstSectionId: 4000 }),
  ], { database: DATASET });
  const study = plan.studies[0];

  assert.equal(study.blocks.length, MAX_RECIPE_BLOCKS);
  assert.equal(Object.hasOwn(study, "parts"), false, "no parts key at all");
  assert.deepEqual(
    Object.keys(study).sort(),
    ["blocks", "id", "problems", "projectId", "sectionCount", "sections", "title"],
    "the study's plan record is exactly the round-1 shape",
  );
  assert.deepEqual(study.problems, []);
  assert.equal(JSON.stringify(plan).includes('"parts"'), false);
  const report = formatReport(plan);
  assert.equal(report.includes("SPLIT into"), false);
  assert.equal(report.includes("CANNOT CONVERT"), false);
  assert.ok(report.includes("Studies split into parts: 0 (0 dashboards)"), report);
});

test("one section alone over the limit makes the study not convertible, naming the section and its count", () => {
  // A converted section carries at most three blocks (a tea map's heading, dataset and map), so a ONE-section
  // study of 61 blocks cannot be built from case-study rows: the split's own decision is exercised here, on
  // the plan record it takes. The apply refusal for a not-convertible study is pinned below, with a
  // cross-part reference (which a real study CAN carry).
  const blocks = Array.from({ length: MAX_RECIPE_BLOCKS + 1 }, (_, index) => ({
    id: `s77_block${index}`.slice(0, 32), type: "text", settings: { content: "x" }, sectionId: 77,
  }));
  const studyPlan = {
    id: 3, title: "One big section", projectId: PROJECT, sectionCount: 1, blocks, sections: [], problems: [],
  };

  const split = planStudyParts(studyPlan);
  assert.equal(split.parts, null, "no parts: the study cannot be split");
  assert.deepEqual(split.problems, [{
    sectionId: 77,
    code: "section_over_limit",
    detail: `${MAX_RECIPE_BLOCKS + 1} blocks, over the dashboard limit of ${MAX_RECIPE_BLOCKS}`,
  }]);

  // In the plan the study is marked by that problem entry (and carries no parts), and the report says it.
  const marked = { ...studyPlan, problems: split.problems };
  const report = formatReport({ mode: "dry-run", dbPath: "backup.db", database: DATASET, studies: [marked] });
  assert.ok(
    report.includes(`  CANNOT CONVERT: section 77 has ${MAX_RECIPE_BLOCKS + 1} blocks, over the dashboard limit of ${MAX_RECIPE_BLOCKS}`),
    report,
  );
  assert.ok(report.includes("Studies that cannot be converted: 1"), report);
  assert.ok(report.includes("Studies split into parts: 0 (0 dashboards)"), report);
});

test("a chart in Part 2 naming a dataset block of Part 1 makes the study not convertible", async () => {
  // Part 1 is filled to exactly 60 blocks by 58 text sections and a chart; Part 2's chart names Part 1's
  // dataset block id, so it would draw nothing in a dashboard of its own. The plan says so and never carries
  // parts, and apply refuses before anything is written.
  const file = await makeBackup([crossPartStudy()]);
  const jsonPath = join(scratch(), "plan.json");
  const dry = await runCli(["--db", file, "--database", DATASET, "--json", jsonPath]);
  assert.equal(dry.code, 0, dry.stderr);

  const study = JSON.parse(readFileSync(jsonPath, "utf8")).studies[0];
  assert.equal(study.blocks.length, 62);
  assert.equal(Object.hasOwn(study, "parts"), false, "a study with a cross-part reference is not split");
  const problem = study.problems.find((entry) => entry.code === "cross_part_reference");
  assert.ok(problem, `the plan records the cross-part reference: ${JSON.stringify(study.problems)}`);
  assert.equal(problem.sectionId, 2070);
  assert.match(problem.detail, /^block s2070_chart \(part 2\) names s2060_data, which is in part 1$/);
  assert.ok(
    dry.stdout.includes("  CANNOT CONVERT: section 2070: block s2070_chart (part 2) names s2060_data, which is in part 1"),
    dry.stdout,
  );
  assert.ok(dry.stdout.includes("Studies that cannot be converted: 1"), dry.stdout);

  // Apply: the same plan, refused before the backup and the first write.
  const home = await makeHome({ studies: [crossPartStudy()] });
  const digest = await planDigestOf(home);
  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 1);
  assert.ok(
    run.stderr.includes('study 1 "Cross reference": section 2070: block s2070_chart (part 2) names s2060_data, which is in part 1'),
    run.stderr,
  );
  assert.match(run.stderr, /cannot be split into dashboards/, run.stderr);
  assert.match(run.stderr, /Nothing was written/, run.stderr);
  assert.equal(reportCount(home), 0, "no dashboard was written");
  assert.equal(existsSync(join(home, "backups")), false, "the refusal takes no backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "and writes no ledger");
  assert.equal(run.stdout.includes("Backup of the live database"), false);
});

test("a study that cannot be split refuses the whole run before the first study is written", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 1, title: "Fine", blockCount: 2, firstSectionId: 100 }),
      { ...crossPartStudy(), id: 2, title: "Broken split" },
    ],
  });
  // The second study's ids are the fixture's own, and its title is the second study's.
  const digest = await planDigestOf(home);

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 1);
  assert.ok(run.stderr.includes('study 2 "Broken split": section 2070: block s2070_chart (part 2) names s2060_data'), run.stderr);
  assert.equal(run.stderr.includes('study 1 "Fine":'), false, "the study that could be written is not refused");
  assert.equal(reportCount(home), 0, "study 1 was NOT saved either: the check runs before the first write");
  assert.equal(existsSync(join(home, "backups")), false, "no backup was taken");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "no ledger was written");
  assert.equal(run.stdout.includes('study 1 "Fine": dashboard'), false, "no study was written");
});

test("apply writes one sealed draft per part of an 81-block study, and ledgers every part", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 1, title: "Tea exports", blockCount: 2, firstSectionId: 100 }),
      bigStudy({ id: 2, title: "Big chapter", firstSectionId: 1000 }),
    ],
  });
  const digest = await planDigestOf(home);

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 0, run.stderr);

  // Three drafts: the small study and the two parts of the big one, each with the part's own title.
  const reports = rows(liveFile(home), "SELECT * FROM reports ORDER BY title");
  assert.deepEqual(
    reports.map((report) => report.title),
    ["Big chapter (Part 1)", "Big chapter (Part 2)", "Tea exports"],
  );
  const byTitle = new Map(reports.map((report) => [report.title, report]));
  const blocksOf = (title) => JSON.parse(byTitle.get(title).recipe_json).blocks;
  assert.equal(blocksOf("Tea exports").length, 2);
  assert.equal(blocksOf("Big chapter (Part 1)").length, 60);
  assert.equal(blocksOf("Big chapter (Part 2)").length, 21);
  // No section is cut across the two parts: sections 1000–1029 are in Part 1, 1030–1039 in Part 2.
  const sectionOf = (blockId) => Number(String(blockId).slice(1).split("_")[0]);
  assert.equal(blocksOf("Big chapter (Part 1)").every((block) => sectionOf(block.id) <= 1029), true);
  assert.equal(blocksOf("Big chapter (Part 2)").every((block) => sectionOf(block.id) >= 1030), true);

  // Every draft is a draft dashboard whose head revision carries a SEALED owner author proof.
  const seed = seedOfHome(home);
  const raw = new Database(liveFile(home), { readonly: true });
  try {
    const shim = asyncShim(raw);
    for (const report of reports) {
      assert.equal(report.delivery_mode, "dashboard");
      assert.equal(report.status, "draft");
      assert.equal(report.bot_id, null, "the bot-less owner path");
      assert.equal(report.recipe_rev, 1);
      const sealed = await ownerSealedRevisions(shim, seed, report.id, 1);
      assert.equal(sealed.has(1), true, `dashboard ${report.id} revision 1 is provably owner-written`);
    }
  } finally {
    raw.close();
  }

  // The ledger: the small study under its own key, each part under "<studyId>#<part>".
  const ledger = ledgerOf(home);
  assert.deepEqual(Object.keys(ledger.studies), ["1", "2#1", "2#2"]);
  assert.equal(ledger.studies["1"].reportId, byTitle.get("Tea exports").id);
  assert.equal(ledger.studies["2#1"].reportId, byTitle.get("Big chapter (Part 1)").id);
  assert.equal(ledger.studies["2#2"].reportId, byTitle.get("Big chapter (Part 2)").id);
  assert.equal(ledger.studies["2#1"].part, 1);
  assert.equal(ledger.studies["2#2"].part, 2);
  assert.equal(ledger.studies["2#1"].studyId, 2);
  assert.equal(readdirSync(join(home, "backups")).length, 1, "one backup for the whole run");
});

test("a re-run resumes per part: only the part the ledger does not record is created", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 1, title: "Tea exports", blockCount: 2, firstSectionId: 100 }),
      bigStudy({ id: 2, title: "Big chapter", firstSectionId: 1000 }),
    ],
  });
  const digest = await planDigestOf(home);
  const first = await runCli(applyArgs(digest), { home });
  assert.equal(first.code, 0, first.stderr);

  // The operator's state after an interrupted run: Part 2's dashboard is gone and so is its ledger entry.
  const before = ledgerOf(home);
  const oldPartTwo = before.studies["2#2"].reportId;
  delete before.studies["2#2"];
  writeFileSync(conversionLedgerPathOf(home), `${JSON.stringify(before, null, 2)}\n`, { mode: 0o600 });
  exec(liveFile(home), "DELETE FROM reports WHERE id = ?", [oldPartTwo]);
  assert.equal(reportCount(home), 2, "study 1 and Part 1 are still there");

  const resumed = await runCli(applyArgs(digest), { home });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(reportCount(home), 3, "only Part 2 was created");
  const after = ledgerOf(home);
  assert.deepEqual(Object.keys(after.studies), ["1", "2#1", "2#2"]);
  assert.equal(after.studies["1"].reportId, before.studies["1"].reportId, "study 1 was not recreated");
  assert.equal(after.studies["2#1"].reportId, before.studies["2#1"].reportId, "Part 1 was not recreated");
  assert.notEqual(after.studies["2#2"].reportId, oldPartTwo, "Part 2 is the new dashboard");
  const titles = rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title);
  assert.deepEqual(titles, ["Big chapter (Part 1)", "Big chapter (Part 2)", "Tea exports"]);
  assert.match(resumed.stdout, /already converted/, "the parts the ledger records are skipped");
  assert.equal(readdirSync(join(home, "backups")).length, 2, "the resume takes its own backup");
});

/* ================== ROUND 3: the plan digest covers a split study's parts ================== */

// The digest is the owner's approval of WHAT GETS WRITTEN, and a split study is written as several dashboards.
// Round 2 left the digest hashing only `{id, title, blocks[{type, settings}]}`, so an owner who approved an
// UNSPLIT plan still matched a run that wrote two dashboards, and a later change to the cut (a different
// MAX_RECIPE_BLOCKS, say) changed what was written without changing the digest. A study WITH `parts` now hashes
// them too; a study WITHOUT them hashes exactly as before (round 1's pinned digest below is unchanged).

/** Every study in a dry run's `--json` plan, digest stripped, as the old (round-1/2) hash saw it. */
const oldDigestOf = (plan) => planDigest(withoutParts(plan));

test("a split study's parts are in the digest: the same plan with `parts` removed hashes differently", () => {
  const plan = buildPlan([bigStudy()], { database: DATASET });
  const study = plan.studies[0];
  assert.equal(study.parts.length, 2, "the 81-block study really is split");

  // (i) the digest covers the parts: dropping them is a DIFFERENT digest, so a run that now writes two
  // dashboards cannot match the digest of the plan that had not been split.
  const unsplit = withoutParts(plan);
  assert.notEqual(plan.digest, oldDigestOf(plan), "the parts are hashed, not only printed");
  assert.equal(planDigest(plan), plan.digest, "the digest is deterministic");
  // Only the cut is hashed on top of the study: its own block list is untouched by the split.
  assert.deepEqual(unsplit.studies[0].blocks, study.blocks);

  // A plan with no split study is unchanged: with no `parts` to cover, the digest is the round-1 one.
  const small = buildPlan([
    textStudy({ id: 1, title: "Small", blockCount: 2, firstSectionId: 100 }),
  ], { database: DATASET });
  assert.equal(Object.hasOwn(small.studies[0], "parts"), false, "no parts key at all");
  assert.equal(planDigest(small), oldDigestOf(small), "an unsplit plan hashes as it always did");
});

test("moving one section from Part 1 to Part 2 changes the digest (same blocks, different cut)", () => {
  const plan = buildPlan([bigStudy()], { database: DATASET });
  const recut = recutPlan(plan);
  const before = plan.studies[0];
  const after = recut.studies[0];

  // The blocks are the SAME blocks, in the same study-level order: only the cut moved.
  assert.deepEqual(after.blocks, before.blocks, "the study's own block list did not move");
  assert.deepEqual(
    after.parts.flatMap((part) => part.blocks.map((block) => block.id)).sort(),
    before.parts.flatMap((part) => part.blocks.map((block) => block.id)).sort(),
  );
  assert.notDeepEqual(
    after.parts.map((part) => part.blocks.map((block) => block.id)),
    before.parts.map((part) => part.blocks.map((block) => block.id)),
    "the sections really did move between parts",
  );

  // (ii) a different cut of the same blocks is a different digest — what the owner approved is what is written.
  assert.notEqual(planDigest(recut), plan.digest);
});

test("changing a part's title changes the digest", () => {
  const plan = buildPlan([bigStudy()], { database: DATASET });
  const renamed = structuredClone(plan);
  renamed.studies[0].parts[1].title = "Big chapter (Part 2 of 2)";

  // (iii) the part's title is what its dashboard is called, so it is part of the approval.
  assert.notEqual(planDigest(renamed), plan.digest);
  // Nothing else changed: Part 1 is byte for byte the same record.
  assert.deepEqual(renamed.studies[0].parts[0], plan.studies[0].parts[0]);
});

test("apply refuses the OLD unsplit digest of a split plan, and writes both parts for the new one", async () => {
  // (v) The owner's approval is the dry run's digest. A digest from BEFORE the parts were covered (the same
  // plan with its `parts` removed) must be a mismatch, and a mismatch writes nothing at all.
  const home = await makeHome({ studies: [bigStudy({ id: 2, title: "Big chapter", firstSectionId: 1000 })] });
  const copy = join(scratch(), "backup.db");
  copyFileSync(liveFile(home), copy);
  const jsonPath = join(scratch(), "plan.json");
  const dry = await runCli(["--db", copy, "--database", DATASET, "--json", jsonPath], { home });
  assert.equal(dry.code, 0, dry.stderr);
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(plan.studies[0].parts.length, 2, "the reviewed plan writes two dashboards");
  assert.match(plan.digest, /^[0-9a-f]{64}$/);
  assert.ok(dry.stdout.includes(`Plan digest: ${plan.digest}`), dry.stdout);

  const oldDigest = oldDigestOf(plan);
  assert.match(oldDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(oldDigest, plan.digest, "the plan's old unsplit digest is not this plan's digest any more");

  const stale = await runCli(applyArgs(oldDigest), { home });
  assert.equal(stale.code, 1, stale.stdout);
  assert.ok(
    stale.stderr.includes(`refusing: --plan-digest ${oldDigest} is not the digest of the plan this run built.`),
    stale.stderr,
  );
  assert.ok(stale.stderr.includes(`This run's plan digest: ${plan.digest}`), stale.stderr);
  assert.match(stale.stderr, /Nothing was written/);
  assert.equal(reportCount(home), 0, "the old digest wrote no dashboard");
  assert.equal(existsSync(join(home, "backups")), false, "and took no backup");
  assert.equal(existsSync(conversionLedgerPathOf(home)), false, "and wrote no ledger");

  // The digest the dry run printed is the one that writes: the study's two parts, each its own sealed draft.
  const run = await runCli(applyArgs(plan.digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(reportCount(home), 2, "one dashboard per part");
  const titles = rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title);
  assert.deepEqual(titles, ["Big chapter (Part 1)", "Big chapter (Part 2)"]);
  assert.deepEqual(Object.keys(ledgerOf(home).studies).sort(), ["2#1", "2#2"]);

  const seed = seedOfHome(home);
  const raw = new Database(liveFile(home), { readonly: true });
  try {
    const shim = asyncShim(raw);
    for (const report of rows(liveFile(home), "SELECT id FROM reports")) {
      const sealed = await ownerSealedRevisions(shim, seed, report.id, 1);
      assert.equal(sealed.has(1), true, `dashboard ${report.id} revision 1 is provably owner-written`);
    }
  } finally {
    raw.close();
  }
});

test("a study recorded under the plain \"<studyId>\" ledger key is still honoured after this change", async () => {
  const home = await makeHome({
    studies: [textStudy({ id: 1, title: "Small", blockCount: 2, firstSectionId: 100 })],
  });
  const digest = await planDigestOf(home);
  const first = await runCli(applyArgs(digest), { home });
  assert.equal(first.code, 0, first.stderr);

  // An unsplit study keeps the round-1 key and entry shape: `"1"`, with no `part` field.
  const ledger = ledgerOf(home);
  assert.deepEqual(Object.keys(ledger.studies), ["1"]);
  assert.deepEqual(Object.keys(ledger.studies["1"]).sort(), ["convertedAt", "reportId", "rev", "studyId"]);

  // The old form is read and honoured: nothing is created twice and the ledger is left exactly as it was.
  const second = await runCli(applyArgs(digest), { home });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(reportCount(home), 1);
  assert.deepEqual(ledgerOf(home), ledger);
  assert.ok(second.stdout.includes('study 1 "Small": already converted'), second.stdout);
  assert.equal(readdirSync(join(home, "backups")).length, 1, "a run with nothing to write takes no backup");
});

/* ========= ROUND 4: a study converted AS PARTS is never converted again as one whole dashboard ========= */

// The ledger's plain key (`"<id>"`) meant "this study is done", but the as-parts conversion writes only
// `"<id>#1"`, `"<id>#2"`, … for a study it split. A study that has since SHRUNK back under the dashboard
// limit is unsplit in today's plan, so it landed in the pending list and the run created a NEW whole dashboard
// beside the parts the owner already has. Such a study is now skipped, naming the dashboards the ledger
// records. The mirror case is unchanged: a study recorded under its plain key is done whole even when today's
// plan would split it, and a study recorded as parts that is STILL split today resumes per part as before.

/** Insert one draft dashboard row (the test fixture's own write; nothing in the product reads it as a plan). */
function insertDraft(file, { id, title }) {
  exec(
    file,
    `INSERT INTO reports (id, project_id, owner, bot_id, title, status, delivery_mode, recipe_rev, created_at, updated_at)
     VALUES (?, ?, 'owner', NULL, ?, 'draft', 'dashboard', 1, ?, ?)`,
    [id, PROJECT, title, Date.now(), Date.now()],
  );
}

/** Write a conversion ledger carrying exactly these entries (the keys the conversion itself writes). */
function writeLedger(home, studies) {
  writeFileSync(conversionLedgerPathOf(home), `${JSON.stringify({ v: 1, studies })}\n`, { mode: 0o600 });
}

/** The entry shape the as-parts conversion writes for one part of a split study. */
const partEntry = (studyId, part, reportId) => ({
  studyId, part, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z",
});

/** The same entry shape for a study converted as ONE dashboard (the plain `"<studyId>"` key). */
const wholeEntry = (studyId, reportId) => ({
  studyId, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z",
});

/** A dry run on a COPY of this home's crow.db: the plan the owner reviews, digest included. */
async function dryPlanOf(home) {
  const copy = join(scratch(), "backup.db");
  copyFileSync(liveFile(home), copy);
  const jsonPath = join(scratch(), "plan.json");
  const run = await runCli(["--db", copy, "--database", DATASET, "--json", jsonPath], { home });
  assert.equal(run.code, 0, run.stderr);
  const plan = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.match(plan.digest, /^[0-9a-f]{64}$/, "the reviewed plan carries its digest");
  assert.ok(run.stdout.includes(`Plan digest: ${plan.digest}`), run.stdout);
  return plan;
}

test("a study converted as parts and unsplit today is skipped, naming its parts, never converted whole", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 7, title: "Shrunk chapter", blockCount: 2, firstSectionId: 700 }),
      textStudy({ id: 8, title: "Still to convert", blockCount: 2, firstSectionId: 800 }),
    ],
  });
  // Today's plan really does NOT split study 7: its two sections are two blocks, far under the limit.
  const plan = await dryPlanOf(home);
  assert.equal(Object.hasOwn(plan.studies[0], "parts"), false, "study 7 is under the limit, so it is unsplit today");

  // What the owner already has: the two dashboards an earlier as-parts conversion wrote, and their ledger.
  const partOne = "rpt-aaaaaaaaaaaaaaaa";
  const partTwo = "rpt-bbbbbbbbbbbbbbbb";
  insertDraft(liveFile(home), { id: partOne, title: "Shrunk chapter (Part 1)" });
  insertDraft(liveFile(home), { id: partTwo, title: "Shrunk chapter (Part 2)" });
  writeLedger(home, { "7#1": partEntry(7, 1, partOne), "7#2": partEntry(7, 2, partTwo) });

  const run = await runCli(applyArgs(plan.digest), { home });
  assert.equal(run.code, 0, run.stderr);

  // THE FIX: the one line naming the parts it is already converted as, and no whole dashboard beside them.
  assert.ok(
    run.stdout.includes(
      `study 7 "Shrunk chapter": already converted as 2 parts (${partOne}, ${partTwo});`
      + " not converted again as one dashboard",
    ),
    run.stdout,
  );
  assert.equal(reportCount(home), 3, "study 7 was not written again: only study 8's dashboard is new");
  assert.deepEqual(
    rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title),
    ["Shrunk chapter (Part 1)", "Shrunk chapter (Part 2)", "Still to convert"],
  );
  // The other pending study is still converted, exactly as before.
  assert.ok(run.stdout.includes('study 8 "Still to convert": dashboard rpt-'), run.stdout);
  // The ledger keeps the recorded parts byte for byte and gains the remaining study's own entry.
  const ledger = ledgerOf(home);
  assert.deepEqual(Object.keys(ledger.studies).sort(), ["7#1", "7#2", "8"]);
  assert.deepEqual(ledger.studies["7#1"], partEntry(7, 1, partOne), "the recorded part is left untouched");
  assert.deepEqual(ledger.studies["7#2"], partEntry(7, 2, partTwo), "the recorded part is left untouched");
  assert.equal(ledger.studies["8"].studyId, 8);
  assert.equal("part" in ledger.studies["8"], false, "the remaining study keeps the plain entry form");
});

test("the mirror case stays: a study recorded under its plain key is done whole although the plan now splits it", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 7, title: "Grown chapter", blockCount: MAX_RECIPE_BLOCKS + 1, firstSectionId: 700 }),
    ],
  });
  // Today's plan WOULD split this study into two dashboards: the ledger's plain key must still win.
  const plan = await dryPlanOf(home);
  assert.equal(plan.studies[0].parts.length, 2, "the plan split the study into two parts today");

  const whole = "rpt-cccccccccccccccc";
  insertDraft(liveFile(home), { id: whole, title: "Grown chapter" });
  writeLedger(home, { 7: wholeEntry(7, whole) });

  const run = await runCli(applyArgs(plan.digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(reportCount(home), 1, "no part was created: the whole dashboard the ledger records stands");
  assert.deepEqual(
    rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title),
    ["Grown chapter"],
  );
  assert.ok(
    run.stdout.includes(`study 7 "Grown chapter": already converted, dashboard ${whole} (revision 1)`),
    run.stdout,
  );
  assert.equal(run.stderr.includes("cannot be split"), false, "the done study is not judged against the split");
  assert.deepEqual(ledgerOf(home).studies, { 7: wholeEntry(7, whole) }, "the ledger is unchanged");
  assert.equal(existsSync(join(home, "backups")), false, "a run with nothing to write takes no backup");
});

test("the parts-skip run's backup and ledger behave as before for the remaining studies", async () => {
  const home = await makeHome({
    studies: [
      textStudy({ id: 5, title: "Kept as parts", blockCount: 2, firstSectionId: 500 }),
      textStudy({ id: 6, title: "Converted now", blockCount: 2, firstSectionId: 600 }),
    ],
  });
  const digest = await planDigestOf(home);
  const partOne = "rpt-dddddddddddddddd";
  const partTwo = "rpt-eeeeeeeeeeeeeeee";
  insertDraft(liveFile(home), { id: partOne, title: "Kept as parts (Part 1)" });
  insertDraft(liveFile(home), { id: partTwo, title: "Kept as parts (Part 2)" });
  writeLedger(home, { "5#1": partEntry(5, 1, partOne), "5#2": partEntry(5, 2, partTwo) });

  const run = await runCli(applyArgs(digest), { home });
  assert.equal(run.code, 0, run.stderr);
  assert.ok(
    run.stdout.includes(
      `study 5 "Kept as parts": already converted as 2 parts (${partOne}, ${partTwo});`
      + " not converted again as one dashboard",
    ),
    run.stdout,
  );

  // ONE backup for the run, taken before the write: it holds the two drafts that existed, never study 6's.
  const backups = readdirSync(join(home, "backups"));
  assert.equal(backups.length, 1, "the run takes its one backup");
  const backupFile = join(home, "backups", backups[0]);
  assert.ok(run.stdout.includes(`Backup of the live database: ${backupFile}`), run.stdout);
  assert.deepEqual(
    rows(backupFile, "SELECT title FROM reports ORDER BY title").map((row) => row.title),
    ["Kept as parts (Part 1)", "Kept as parts (Part 2)"],
    "the backup is the database as it was before this run wrote",
  );
  assert.deepEqual(
    rows(liveFile(home), "SELECT title FROM reports ORDER BY title").map((row) => row.title),
    ["Converted now", "Kept as parts (Part 1)", "Kept as parts (Part 2)"],
  );

  // The ledger: the parts as they were, plus study 6's plain entry, in reading order.
  const ledger = ledgerOf(home);
  assert.deepEqual(Object.keys(ledger.studies).sort(), ["5#1", "5#2", "6"]);
  assert.deepEqual(ledger.studies["5#1"], partEntry(5, 1, partOne));
  assert.deepEqual(ledger.studies["5#2"], partEntry(5, 2, partTwo));
  const converted = rows(liveFile(home), "SELECT id FROM reports WHERE title = 'Converted now'");
  assert.equal(converted.length, 1, "the remaining study really got its dashboard");
  assert.equal(ledger.studies["6"].reportId, converted[0].id);
});