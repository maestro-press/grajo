// A converted case study back to the BLOG as a fresh draft body (plan 64/T8), through the owner CLI
// `scripts/data-dashboard/publish-dashboard-post.mjs`.
//
// The owner's decisions this file pins:
//   - the body comes from each dashboard's LATEST SAVED recipe, run fresh at publish time (`runRecipe` with
//     the `preview` trigger: no run row, no version, no mail, no artifact);
//   - the post is written as a DRAFT and stays one: the CLI never writes `status`, and a target that is
//     already `published` is REFUSED ("post <id> is published; unpublish it first") with nothing written;
//   - the target is the study's EXISTING post (`data_case_studies.blog_post_id`), keeping its slug byte for
//     byte; a study with NO post gets a NEW DRAFT post (owner decision Q4 = A) — titled with the study's
//     title, `public`, slug from `generateSlug(title)`, body from the rendered dashboards, figures named
//     `p<newId>-…`, linked with `UPDATE … WHERE blog_post_id IS NULL`, all in ONE transaction, and rolled
//     back whole if that link matches no row (a post was linked meanwhile);
//   - a study converted into parts (`<id>#1`, `<id>#2`, …) becomes ONE post: Part 1's body, then Part 2's;
//   - charts are mapped onto the blog's OWN chart.js renderer, and anything outside the supported subset
//     refuses the WHOLE publish by block id (a chart is never drawn wrong);
//   - `--dry-run` renders, prints the body size and figure count, and writes NOTHING (no upload, no DB write).
//
// EVERY test builds a FAKE `CROW_HOME` in a temp dir (`<home>/data/crow.db`, `<home>/data/projects/…`,
// `<home>/secrets/…`) and points CROW_HOME / CROW_DATA_DIR / CROW_DB_PATH at it for the length of one run.
// No test ever opens a real `~/.crow*` file, and the fake home's directory name is not a `.crow*` home.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";
import { createReport } from "../servers/gateway/reports/store.js";
import { ownerSaveRecipe } from "../servers/gateway/reports/approvals.js";
import { createDbClient } from "../servers/db.js";
import { OWNER_MD_MAX_INPUT, renderMarkdown } from "../servers/blog/renderer.js";
import {
  bodySizeRefusal, chartConfigFromSpec, renderDashboardBody,
} from "../servers/blog/dashboard-publish.js";
import { conversionLedgerPathOf, ledgerKeyOf } from "../scripts/data-dashboard/apply-case-studies.mjs";
import { main, publishDashboardPost } from "../scripts/data-dashboard/publish-dashboard-post.mjs";

const dirs = [];
after(() => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
});

const PROJECT = 7;
const STUDY = 7;
const DATASET = "tea_data.db";
const SCRIPT = fileURLToPath(new URL("../scripts/data-dashboard/publish-dashboard-post.mjs", import.meta.url));

/** A directory this test owns, removed afterwards. Never named like a real `.crow*` home. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crow-dd-blog-republish-"));
  dirs.push(dir);
  return dir;
}

/** The libsql-shaped surface the bundle's init function and the reports store take, over a raw handle. */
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

/** The blog's own `blog_posts` DDL (scripts/init-db.js), so a row here is a row the blog would accept. */
const BLOG_POSTS_DDL = `
  CREATE TABLE IF NOT EXISTS blog_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    excerpt TEXT,
    author TEXT,
    status TEXT DEFAULT 'draft' CHECK(status IN ('draft', 'published', 'archived')),
    visibility TEXT DEFAULT 'private' CHECK(visibility IN ('private', 'public', 'peers')),
    cover_image_key TEXT,
    tags TEXT,
    nostr_event_id TEXT,
    published_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`;

/** The two real stored chart specs (the shapes `servers/shared/chart-spec.js` writes). */
const BAR_SPEC = {
  $schema: "https://vega.github.io/schema/vega-lite/v5.json",
  encoding: {
    x: { field: "District", sort: null, type: "nominal" },
    y: { field: "Econ", type: "quantitative" },
  },
  mark: { type: "bar" },
  width: "container",
};
const LINE_SPEC = {
  $schema: "https://vega.github.io/schema/vega-lite/v5.json",
  encoding: {
    x: { field: "District", sort: null, type: "ordinal" },
    y: { field: "Econ", type: "quantitative" },
    color: { field: "Organization", type: "nominal" },
  },
  mark: { point: true, type: "line" },
};
const PIE_SPEC = {
  $schema: "https://vega.github.io/schema/vega-lite/v5.json",
  encoding: {
    theta: { field: "Econ", type: "quantitative" },
    color: { field: "District", type: "nominal" },
  },
  mark: { type: "arc" },
};

/** One dashboard's recipe: its own words, the dataset, and the chart drawn from it. */
function chartRecipe({ text = "Part one words.", spec = BAR_SPEC, chartId = "c1" } = {}) {
  return {
    blocks: [
      { id: "t1", type: "text", settings: { content: text } },
      { id: "d1", type: "dataset", settings: { database: DATASET, sql: "SELECT District, Econ FROM stats ORDER BY District" } },
      { id: chartId, type: "chart", settings: { spec } },
    ],
  };
}

/** A text-only recipe, for the tests that are about the post rather than the figures. */
function textRecipe(text) {
  return { blocks: [{ id: "t1", type: "text", settings: { content: text } }] };
}

/**
 * A fake Crow home carrying: this instance's own `crow.db` with the real reports schema and the bundle's
 * case-study tables, a project and its dataset file, one study with (or without) a post, one owner-saved
 * DRAFT dashboard per part, and the conversion ledger that names them.
 *
 * The recipes are saved through `ownerSaveRecipe` with the home's own keychain seed, so each revision
 * carries the owner's author seal — which is what the `preview` trigger's source gate reads (the owner
 * chain). That is exactly the shape `convert-case-studies --apply` leaves behind.
 *
 * @param {{withPost?: boolean, postStatus?: string, parts?: object[], studyId?: number}} [options]
 * @returns {Promise<{home: string, postId: number|null, reportIds: string[]}>}
 */
async function makeWorld({ withPost = true, postStatus = "draft", parts = [chartRecipe()], studyId = STUDY } = {}) {
  const home = scratch();
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const key = { v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") };
  writeFileSync(join(home, "secrets", "keychain.key"), `${JSON.stringify(key)}\n`, { mode: 0o600 });

  // The project's own datasets folder, where a `dataset` block may read (its own realpath rules).
  const databases = join(home, "data", "projects", String(PROJECT), "databases");
  mkdirSync(databases, { recursive: true });
  const data = new Database(join(databases, DATASET));
  try {
    data.exec("CREATE TABLE stats (District TEXT, Econ REAL)");
    const insert = data.prepare("INSERT INTO stats (District, Econ) VALUES (?, ?)");
    for (const [district, econ] of [["Alpha", 12], ["Beta", 30], ["Gamma", 21]]) insert.run(district, econ);
  } finally {
    data.close();
  }

  const raw = new Database(join(home, "data", "crow.db"));
  let postId = null;
  try {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS project_spaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT, name TEXT, workspace_dir TEXT,
        status TEXT DEFAULT 'active'
      );
      CREATE TABLE IF NOT EXISTS data_backends (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, name TEXT, status TEXT
      );
      CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    `);
    raw.exec(BLOG_POSTS_DDL);
    raw.exec(REPORTS_DDL);
    raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
    raw.exec(REPORTS_RUNS_DDL);
    raw.exec(REPORTS_SEND_DDL);
    await initDataDashboardTables(asyncShim(raw));
    raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
    if (withPost) {
      postId = Number(raw.prepare(
        `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
         VALUES ('chapter-x-test', 'Chapter X', 'The old body.', 'old', ?, 'public')`,
      ).run(postStatus).lastInsertRowid);
    }
    raw.prepare("INSERT INTO data_case_studies (id, project_id, title, blog_post_id) VALUES (?, ?, ?, ?)")
      .run(studyId, PROJECT, "Chapter X study", postId);
  } finally {
    raw.close();
  }

  const seed = Buffer.from(key.key, "base64");
  const db = createDbClient(join(home, "data", "crow.db"));
  const reportIds = [];
  try {
    for (const [index, recipe] of parts.entries()) {
      const report = await createReport(db, {
        projectId: PROJECT, owner: "owner", botId: null, title: `Part ${index + 1}`, deliveryMode: "dashboard",
      });
      const saved = await ownerSaveRecipe(db, { loadSeed: async () => seed }, {
        reportId: report.id, recipe, actor: { kind: "owner" },
      });
      assert.equal(saved.authorSealed, true, "the saved revision carries the owner's seal (the source gate's owner chain)");
      reportIds.push(report.id);
    }
  } finally {
    db.close();
  }

  const studies = {};
  for (const [index, reportId] of reportIds.entries()) {
    const part = parts.length > 1 ? index + 1 : null;
    const key = ledgerKeyOf(studyId, part);
    studies[key] = part == null
      ? { studyId, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z" }
      : { studyId, part, reportId, rev: 1, convertedAt: "2026-12-05T00:00:00.000Z" };
  }
  writeFileSync(
    conversionLedgerPathOf(home),
    `${JSON.stringify({ v: 1, studies })}\n`,
    { mode: 0o600 },
  );
  return { home, postId, reportIds };
}

/** A text sink that also answers what has been written so far. */
function capture() {
  let text = "";
  return { stream: { write: (chunk) => { text += chunk; return true; } }, text: () => text };
}

/**
 * Run `fn` with the instance paths pointed at `home` (CROW_HOME / CROW_DATA_DIR / CROW_DB_PATH), and put
 * back exactly what was there afterwards. Every run in this file goes through here, so no test can reach a
 * real home even by accident.
 */
async function withHome(home, fn) {
  const previous = {
    home: process.env.CROW_HOME,
    data: process.env.CROW_DATA_DIR,
    db: process.env.CROW_DB_PATH,
  };
  process.env.CROW_HOME = home;
  process.env.CROW_DATA_DIR = join(home, "data");
  process.env.CROW_DB_PATH = join(home, "data", "crow.db");
  try {
    return await fn();
  } finally {
    for (const [name, key] of [["CROW_HOME", "home"], ["CROW_DATA_DIR", "data"], ["CROW_DB_PATH", "db"]]) {
      if (previous[key] === undefined) delete process.env[name];
      else process.env[name] = previous[key];
    }
  }
}

/**
 * Run the CLI with the instance paths pointed at `home`, and a FAKE `putFigure` that records every figure
 * the run would upload (so no test ever needs object storage).
 */
async function runCli(argv, { home, deps = {} } = {}) {
  const stdout = capture();
  const stderr = capture();
  const puts = [];
  return withHome(home, async () => {
    const code = await main({
      argv,
      stdout: stdout.stream,
      stderr: stderr.stream,
      deps: {
        putFigure: async (key, buffer) => { puts.push({ key, bytes: Buffer.from(buffer) }); },
        ...deps,
      },
    });
    return { code, stdout: stdout.text(), stderr: stderr.text(), puts };
  });
}

/** The publish itself (the CLI's own function), for the tests that read the body it built. */
async function runPublish({ home, apply = false, deps = {} } = {}) {
  const stdout = capture();
  const stderr = capture();
  const puts = [];
  return withHome(home, async () => {
    const result = await publishDashboardPost({
      studyId: STUDY,
      apply,
      out: (text) => { stdout.stream.write(text); },
      err: (text) => { stderr.stream.write(text); },
      deps: {
        putFigure: async (key, buffer) => { puts.push({ key, bytes: Buffer.from(buffer) }); },
        ...deps,
      },
    });
    return { ...result, stdout: stdout.text(), stderr: stderr.text(), puts };
  });
}

/** Run the script as a CHILD PROCESS, the way an operator does, with a hard timeout (a hang never ends). */
function runChild(argv, { home, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...argv], {
      env: {
        ...process.env,
        CROW_HOME: home,
        CROW_DATA_DIR: join(home, "data"),
        CROW_DB_PATH: join(home, "data", "crow.db"),
      },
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

/** One row, read only (a test's own handle; the CLI's own client is never touched). */
function row(home, sql, args = []) {
  const raw = new Database(join(home, "data", "crow.db"), { readonly: true });
  try {
    return raw.prepare(sql).all(...args);
  } finally {
    raw.close();
  }
}

/** The whole of each table this feature could write, as text (the dry-run's before/after). */
function dumpDb(home) {
  return JSON.stringify({
    posts: row(home, "SELECT * FROM blog_posts ORDER BY id"),
    studies: row(home, "SELECT * FROM data_case_studies ORDER BY id"),
    reports: row(home, "SELECT id, status, recipe_rev, updated_at FROM reports ORDER BY id"),
    ledger: readFileSync(conversionLedgerPathOf(home), "utf8"),
  });
}

/* ------------------------------------------------------------------- (a) the chart subset */

test("(a) the two real chart specs map onto the blog renderer; everything outside the subset is refused", () => {
  const bar = chartConfigFromSpec(BAR_SPEC);
  assert.equal(bar.refused, undefined, `the stored bar spec maps: ${bar.refused}`);
  assert.equal(bar.config.type, "bar");
  assert.equal(bar.config.xCol, "District");
  assert.equal(bar.config.yCol, "Econ");
  assert.equal(bar.config.groupCol, undefined, "no colour field means one series");

  const line = chartConfigFromSpec(LINE_SPEC);
  assert.equal(line.refused, undefined, `the stored line spec maps: ${line.refused}`);
  assert.equal(line.config.type, "line", "a line stays a line (its `point` is ignored)");
  assert.equal(line.config.xCol, "District");
  assert.equal(line.config.yCol, "Econ");
  assert.equal(line.config.groupCol, "Organization", "the colour field becomes the group column");

  const scatter = chartConfigFromSpec({
    mark: { type: "point" },
    encoding: {
      x: { field: "Econ", type: "quantitative" },
      y: { field: "Other", type: "quantitative" },
    },
  });
  assert.equal(scatter.refused, undefined, `a point mark is a scatter: ${scatter.refused}`);
  assert.equal(scatter.config.type, "scatter");

  const refusals = [
    ["a pie/arc chart", PIE_SPEC, /arc|pie/i],
    ["a transform", {
      ...BAR_SPEC, transform: [{ calculate: "datum.Econ * 2", as: "twice" }],
    }, /transform/i],
    ["a fold", {
      ...BAR_SPEC, transform: [{ fold: ["Econ"], as: ["key", "value"] }],
    }, /fold/i],
    ["a layer", {
      layer: [
        { mark: { type: "bar" }, encoding: BAR_SPEC.encoding },
        { mark: { type: "line" }, encoding: BAR_SPEC.encoding },
      ],
    }, /layer/i],
    ["data.url", {
      ...BAR_SPEC, data: { url: "https://example.test/rows.json" },
    }, /url/i],
    ["a y naming two fields", {
      mark: { type: "bar" },
      encoding: {
        x: { field: "District", type: "nominal" },
        y: [{ field: "Econ", type: "quantitative" }, { field: "Other", type: "quantitative" }],
      },
    }, /more than one field|two fields/i],
  ];
  for (const [name, spec, shape] of refusals) {
    const mapped = chartConfigFromSpec(spec);
    assert.equal(typeof mapped.refused, "string", `${name} must be refused`);
    assert.ok(mapped.refused.length > 0, `${name} carries a reason`);
    assert.match(mapped.refused, shape, `${name}: the reason names what was refused (${mapped.refused})`);
    assert.equal(mapped.config, undefined, `${name} maps to no config`);
  }
});

/* --------------------------------------------------- (b) + (c) a draft post and its figures */

test("(b) --apply keeps the slug and the draft status, replaces the body and writes one figure", async () => {
  const { home, postId } = await makeWorld();
  const before = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];

  const run = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(run.code, 0, run.stderr);

  const after = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];
  assert.equal(after.slug, before.slug, "the slug is byte for byte what it was");
  assert.equal(after.slug, "chapter-x-test");
  assert.equal(after.status, "draft", "the post is a draft, and stays one");
  assert.equal(after.title, before.title, "the title is not touched");
  assert.notEqual(after.content, before.content, "the body was replaced");
  assert.match(after.content, /Part one words\./, "the recipe's own words are in the body");
  assert.equal(after.content.includes("The old body."), false, "the old body is gone");

  assert.equal(run.puts.length, 1, "exactly one figure was written");
  const put = run.puts[0];
  assert.match(put.key, /^figures\/p\d+-[0-9a-f]{16}\.png$/, `the key is the blog's own figure shape: ${put.key}`);
  assert.equal(put.key, `figures/${put.key.slice("figures/".length)}`);
  assert.ok(put.key.startsWith(`figures/p${postId}-`), "the figure's digits are the post's id, in the post name space");
  assert.equal(put.bytes.subarray(0, 8).toString("latin1"), "\x89PNG\r\n\x1a\n", "the bytes really are a PNG");

  const name = put.key.slice("figures/".length);
  assert.ok(
    after.content.includes(`<figure class="crow-chart"><img src="/blog/figures/${name}" alt="`),
    `the body carries the figure: ${after.content}`,
  );
  assert.match(
    after.content,
    /<figure class="crow-chart"><img src="\/blog\/figures\/p\d+-[0-9a-f]{16}\.png" alt="[^"]*" width="1200" height="800"><\/figure>/,
    "with the renderer's own size attributes",
  );
  assert.equal(
    row(home, "SELECT COUNT(*) AS n FROM report_runs")[0].n,
    0,
    "a publish run writes no run row",
  );
  assert.equal(
    row(home, "SELECT COUNT(*) AS n FROM report_recipe_revisions")[0].n,
    row(home, "SELECT COUNT(*) AS n FROM reports")[0].n,
    "and saves no second revision",
  );
});

test("(c) the body survives the blog's own renderer: the figure and its img are not stripped", async () => {
  const { home } = await makeWorld();
  const run = await runPublish({ home });
  assert.equal(run.exitCode, 0, run.stderr);
  assert.equal(run.puts.length, 0, "a dry run uploads nothing");

  const body = run.body;
  assert.ok(typeof body === "string" && body.length > 0, "the dry run rendered a body");
  const html = renderMarkdown(body);
  assert.ok(
    html.includes('<figure class="crow-chart">'),
    `the figure element survives the sanitizer: ${html}`,
  );
  assert.match(html, /<img src="\/blog\/figures\/p\d+-[0-9a-f]{16}\.png" alt="[^"]*" width="1200" height="800"\s*\/?>|src="\/blog\/figures\/p\d+-[0-9a-f]{16}\.png"/);
  assert.equal(
    (html.match(/<\/figure>/g) || []).length,
    1,
    "one figure, and nothing else was added or dropped",
  );
  assert.match(html, /Part one words\./, "the recipe's own words survive too");
  // Nothing from the figure is stripped: the src, the class and the size are all still there.
  const img = /<img[^>]*src="\/blog\/figures\/[^"]+"[^>]*>/.exec(html);
  assert.ok(img, `the image element is in the sanitized HTML: ${html}`);
  assert.match(img[0], /alt="/, "with its alt text");
  assert.match(img[0], /width="1200"/, "and its width");
  assert.match(img[0], /height="800"/, "and its height");
});

/* ------------------------------------------------------------------ (d) a split study */

test("(d) a study converted into parts becomes ONE post: Part 1's words, then Part 2's", async () => {
  const { home, postId } = await makeWorld({
    parts: [textRecipe("Part one words."), textRecipe("Part two words.")],
  });
  const before = row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n;

  const run = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(run.code, 0, run.stderr);

  assert.equal(row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n, before, "no second post was created");
  const after = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];
  assert.equal(after.slug, "chapter-x-test", "the one existing slug is kept");
  assert.equal(after.status, "draft");
  const one = after.content.indexOf("Part one words.");
  const two = after.content.indexOf("Part two words.");
  assert.ok(one !== -1, "Part 1's words are in the body");
  assert.ok(two !== -1, "Part 2's words are in the body");
  assert.ok(one < two, "and they are in part order");
  assert.equal(run.puts.length, 0, "no figures for a text-only study");
});

/* ----------------------------------------------------------------- (e) a published target */

test("(e) a published target post is refused: nothing put, no content or status change", async () => {
  const { home, postId } = await makeWorld({ postStatus: "published" });
  const before = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];

  const run = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, new RegExp(`post ${postId} is published; unpublish it first`));
  assert.equal(run.puts.length, 0, "no figure was written");

  const after = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];
  assert.deepEqual(after, before, "the post is byte for byte what it was");
  assert.equal(after.status, "published", "and it is still published");
});

/* --------------------------------------------------- (f) a study with no post gets a NEW DRAFT post */

test("(f) a study with no blog post gets a NEW draft post: draft + public, slug from the title, linked, with its figures", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);
  assert.equal(row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n, 0, "the world starts with no post at all");

  const run = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(run.code, 0, run.stderr);

  const posts = row(home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "exactly one post was created");
  const created = posts[0];
  assert.notEqual(created.status, "published", "the new post is NOT published");
  assert.equal(created.status, "draft", "it is the column default: a draft");
  assert.equal(created.visibility, "public", "case-study posts are public");
  assert.equal(created.title, "Chapter X study", "titled with the study's own title");
  assert.equal(created.slug, "chapter-x-study", "the slug is generateSlug(title)");
  assert.equal(created.published_at, null, "nothing was published");

  assert.match(
    run.stdout,
    new RegExp(`study ${STUDY}: created draft post ${created.id} \\(slug chapter-x-study\\)`),
    `the apply says what it created: ${run.stdout}`,
  );

  assert.equal(run.puts.length, 1, "its one figure was put");
  const name = run.puts[0].key.slice("figures/".length);
  assert.match(name, /^p\d+-[0-9a-f]{16}\.png$/);
  assert.ok(name.startsWith(`p${created.id}-`), `the figure is named after the NEW post's id: ${name}`);
  assert.equal(run.puts[0].key, `figures/${name}`);

  assert.equal(created.content.includes("Part one words."), true, "the rendered body is the content");
  assert.ok(
    created.content.includes(`/blog/figures/${name}`),
    `the body carries the figure that was put: ${created.content}`,
  );
  assert.match(created.content, /<figure class="crow-chart">/);
  assert.ok(
    typeof created.excerpt === "string" && created.excerpt.length > 0,
    "the excerpt follows the body, as the blog's own edit path makes it",
  );

  const study = row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0];
  assert.equal(Number(study.blog_post_id), created.id, "the study names the new post");
});

/* ------------------------------------------- (g) one unsupported chart refuses the publish */

test("(g) a recipe with one pie chart refuses the whole publish, naming the block, writing nothing", async () => {
  const { home, postId } = await makeWorld({ parts: [chartRecipe({ spec: PIE_SPEC, chartId: "c9" })] });
  const before = dumpDb(home);

  const run = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /c9/, "the refusal names the block");
  assert.match(run.stderr, /arc|pie/i, "and says what could not be drawn");
  assert.equal(run.puts.length, 0, "no figure was written for the chart that could not be drawn");
  assert.equal(dumpDb(home), before, "nothing was written");

  const after = row(home, "SELECT * FROM blog_posts WHERE id = ?", [postId])[0];
  assert.equal(after.content, "The old body.", "the post was not touched");
});

/* ------------------------------------------------------------------------ (h) the dry run */

test("(h) --dry-run renders, prints the size and figure count, and writes nothing at all", async () => {
  const { home } = await makeWorld();
  const before = dumpDb(home);

  const run = await runCli(["--study", String(STUDY), "--dry-run"], { home });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /chapter-x-test/, "the target post and its slug are printed");
  assert.match(run.stdout, /figures?: 1/, "the figure count is printed");
  assert.match(run.stdout, new RegExp(`Body: \\d+ characters`), "and the body size");
  assert.match(run.stdout, /[Nn]othing was written/, "and the run says it wrote nothing");

  assert.equal(run.puts.length, 0, "no figure was uploaded (the fake putFigure was never called)");
  assert.equal(dumpDb(home), before, "no row and no ledger line moved");
});

/* ---------------------------------------------------- the ledger and the dashboard it names */

test("a missing ledger, a study with no entry, and a ledger entry whose dashboard is gone are all refused", async () => {
  // No ledger at all.
  const bare = await makeWorld();
  rmSync(conversionLedgerPathOf(bare.home));
  const noLedger = await runCli(["--study", String(STUDY), "--apply"], { home: bare.home });
  assert.equal(noLedger.code, 1);
  assert.match(noLedger.stderr, /conversion ledger/);
  assert.equal(noLedger.puts.length, 0);

  // A ledger with no entry for this study.
  const other = await makeWorld();
  writeFileSync(conversionLedgerPathOf(other.home), `${JSON.stringify({ v: 1, studies: {} })}\n`, { mode: 0o600 });
  const noEntry = await runCli(["--study", String(STUDY), "--apply"], { home: other.home });
  assert.equal(noEntry.code, 1);
  assert.match(noEntry.stderr, new RegExp(`no entry for study ${STUDY}`));
  assert.equal(noEntry.puts.length, 0);

  // A ledger entry whose dashboard no longer exists.
  const gone = await makeWorld();
  const reportId = gone.reportIds[0];
  const raw = new Database(join(gone.home, "data", "crow.db"));
  try { raw.prepare("DELETE FROM reports WHERE id = ?").run(reportId); } finally { raw.close(); }
  const before = dumpDb(gone.home);
  const missing = await runCli(["--study", String(STUDY), "--apply"], { home: gone.home });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /no longer exists/);
  assert.ok(missing.stderr.includes(reportId), "the refusal names the dashboard the ledger expects");
  assert.equal(missing.puts.length, 0);
  assert.equal(dumpDb(gone.home), before);
});

/* -------------------------------------------------------- a map section becomes one figure */

test("a choropleth section's SVG becomes a PNG figure, and the rest of its markdown is kept", async () => {
  // A section exactly as `blocks/present/choropleth.js` shapes it: an image reference plus a value list,
  // with the drawing carried as a base64 SVG asset.
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">'
    + '<rect x="0" y="0" width="640" height="400" fill="#ffffff"/></svg>';
  const sections = [
    { type: "text", blockId: "t1", markdown: "Before the map." },
    {
      type: "choropleth",
      blockId: "m1",
      markdown: "![School districts](choropleth-m1.svg)\n\n- Alpha: 12",
      assets: [{ path: "choropleth-m1.svg", contentType: "image/svg+xml", base64: Buffer.from(svg).toString("base64") }],
    },
  ];
  const puts = [];
  const rendered = await renderDashboardBody({
    sections,
    postId: 3,
    renderChart: async () => { throw new Error("no chart in this body"); },
    svgToPng: async (text, options) => {
      assert.equal(typeof text, "string", "the SVG text is what the renderer is handed");
      assert.equal(options.width, 1200, "the map is rendered 1200 px wide");
      return { ok: true, png: Buffer.from(`\x89PNG\r\n\x1a\n${text.length}`, "latin1") };
    },
    putFigure: async (key, buffer) => { puts.push({ key, bytes: buffer }); },
  });
  assert.equal(rendered.ok, true, rendered.reason);
  assert.equal(rendered.markdown.includes("Before the map."), true, "the text section is kept");
  assert.equal(rendered.markdown.includes("- Alpha: 12"), true, "the map's value list is kept");
  assert.equal(rendered.markdown.includes("choropleth-m1.svg"), false, "the relative SVG reference is gone");
  assert.match(rendered.markdown, /<figure class="crow-map"><img src="\/blog\/figures\/p3-[0-9a-f]{16}\.png" alt="School districts"/);
  assert.equal(puts.length, 1);
  assert.match(puts[0].key, /^figures\/p3-[0-9a-f]{16}\.png$/);
});

/* --------------------------------------------------------------- the blog's body-size cap */

test("the body limit is the blog renderer's own, and the refusal names it", () => {
  assert.equal(bodySizeRefusal("x".repeat(OWNER_MD_MAX_INPUT)), null, "exactly at the limit is fine");
  const refusal = bodySizeRefusal("x".repeat(OWNER_MD_MAX_INPUT + 1));
  assert.equal(typeof refusal, "string");
  assert.ok(refusal.includes(String(OWNER_MD_MAX_INPUT)), `the refusal names the limit: ${refusal}`);
});

/* -------------------------------------------------------------- (i) the static guard */

test("(i) the bundle writes no blog post and the retired figure transform is gone", () => {
  const root = new URL("../bundles/data-dashboard/", import.meta.url);
  const files = [];
  const walk = (relative) => {
    for (const entry of readdirSync(new URL(relative, root), { withFileTypes: true })) {
      const child = posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else files.push(child);
    }
  };
  walk(".");
  assert.ok(files.length > 0, "the bundle was walked");

  const writesBlogPost = /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+blog_posts/i;
  for (const file of files) {
    const source = readFileSync(new URL(file, root), "utf8");
    assert.equal(writesBlogPost.test(source), false, `${file} writes blog_posts`);
  }
  for (const name of ["renderSectionFigure", "buildFigureHtml", "figureObjectExists", "fetchGeojsonForSection"]) {
    for (const file of files) {
      assert.equal(
        readFileSync(new URL(file, root), "utf8").includes(name),
        false,
        `${file} still names ${name}`,
      );
    }
  }
  // The column and the FK stay: publishing names the study's post through them.
  const tables = readFileSync(new URL("../bundles/data-dashboard/server/init-tables.js", import.meta.url), "utf8");
  assert.match(tables, /blog_post_id INTEGER REFERENCES blog_posts\(id\) ON DELETE SET NULL/);
});

/* ------------------------------------------------- (j) the CLI process really exits */

test("(j) the CLI runs as a process and exits (no unsettled top-level await)", async () => {
  const { home } = await makeWorld();
  const child = await runChild(["--study", String(STUDY), "--dry-run"], { home });
  assert.equal(child.signal, null, `the process was killed by ${child.signal} (a deadlock)`);
  assert.equal(child.code, 0, `stderr: ${child.stderr}`);
  assert.match(child.stdout, /chapter-x-test/);
  assert.match(child.stdout, /figures?: 1/);
  assert.equal(child.stderr, "", "a clean dry run writes nothing to stderr");
});

/* ------------------------------------------------------------------------------------------------
 * F1: THE REPUBLISH WRITES ITS FIGURES IN THE POST NAME SPACE (`p<postId>-<hash>.png`).
 *
 * A bare `<digits>-<hash>.png` is a case-study SECTION's name, and the public route judges it only by
 * the section rule; a post's own figures therefore carry the `p` prefix, which no section rule reads.
 * ---------------------------------------------------------------------------------------------- */

test("(v) every republished figure is named `p<postId>-<hash>.png`, the shape the route serves", async () => {
  const { home, postId } = await makeWorld();
  const run = await runPublish({ home });
  assert.equal(run.exitCode, 0, run.stderr);

  assert.match(
    run.stdout,
    new RegExp(`Figure figures/p${postId}-[0-9a-f]{16}\\.png`),
    `the dry run lists the figure with the post's own id and the p prefix: ${run.stdout}`,
  );

  const src = /<img src="\/blog\/figures\/([^"]+)" alt=/.exec(run.body);
  assert.ok(src, `the body carries a figure: ${run.body}`);
  assert.match(src[1], /^p\d+-[0-9a-f]{16}\.png$/, `the name is the p-prefixed post shape: ${src[1]}`);
  assert.ok(src[1].startsWith(`p${postId}-`), "its digits are the POST's id");
  assert.equal(
    /^\d+-/.test(src[1]),
    false,
    "and never the bare digits: those are a SECTION's name space, which the public route reads as a section",
  );

  // The owner renderer (the public page's own sanitizer) keeps exactly that name.
  const html = renderMarkdown(run.body);
  assert.ok(html.includes(`/blog/figures/${src[1]}`), `the sanitizer keeps it: ${html}`);
});

/* ------------------------------------------------------------------------------------------------
 * ITEM 3: A RECIPE THAT CARRIES A CUSTOM STEP (OR ANYTHING ELSE THAT CAN REACH THE NETWORK OR A STEP
 * RUNNER) REFUSES THE WHOLE PUBLISH BEFORE ANY RECIPE RUNS.
 * ---------------------------------------------------------------------------------------------- */

/** A recipe with one custom-step block: the block that runs the report's own code through custom-step.js. */
function customStepRecipe() {
  return {
    blocks: [
      // A source the CLI is allowed to run, pointing at a dataset that is NOT there: if any recipe ran,
      // this block would fail the run with "block d1 could not run".
      { id: "d1", type: "dataset", settings: { database: "missing_data.db", sql: "SELECT 1" } },
      { id: "c1", type: "custom", settings: { step: "analyse" } },
    ],
  };
}

test("(3a) a recipe with a custom-step block refuses the publish, naming the dashboard and the block, writing nothing", async () => {
  const { home, postId, reportIds } = await makeWorld({ parts: [customStepRecipe()] });
  const before = dumpDb(home);
  const stepCalls = [];

  const run = await runCli(["--study", String(STUDY), "--apply"], {
    home,
    // The step runner seam: a custom block's step ends up here, and it must never be reached.
    deps: { runStep: async (args) => { stepCalls.push(args); return { ok: true, output: {} }; } },
  });

  assert.equal(run.code, 1, "the publish is refused");
  const first = run.stderr.trim().split("\n")[0];
  assert.ok(first.includes(reportIds[0]), `one line names the dashboard: ${first}`);
  assert.ok(first.includes("c1"), `and the block: ${first}`);
  assert.match(first, /custom/i, "and says it is a custom step");
  assert.equal(
    /could not run/.test(run.stderr),
    false,
    `no recipe ran at all (a source error would say so): ${run.stderr}`,
  );

  assert.equal(stepCalls.length, 0, "the step runner seam was never called");
  assert.equal(run.puts.length, 0, "no figure was written");
  assert.equal(dumpDb(home), before, "no row moved");
  assert.equal(
    row(home, "SELECT content FROM blog_posts WHERE id = ?", [postId])[0].content,
    "The old body.",
    "the post was not touched",
  );
});

test("(3b) the allowed block types are an ALLOW-LIST: a custom step and every network/step type is out", async () => {
  const { ALLOWED_BLOCK_TYPES, refusedBlockOf } = await import(
    "../scripts/data-dashboard/publish-dashboard-post.mjs"
  );

  // The conversion's own blocks, and the blocks that only shape or draw the rows they were handed.
  for (const type of [
    "dataset", "filter", "sort", "dedupe_seen", "diff_last", "enrich_lookup", "link_template",
    "table", "cards", "chart", "choropleth", "layered_map", "map", "text",
  ]) {
    assert.ok(ALLOWED_BLOCK_TYPES.includes(type), `${type} runs on a publish`);
    assert.equal(
      refusedBlockOf({ blocks: [{ id: "b1", type, settings: {} }] }),
      null,
      `${type} is allowed`,
    );
  }

  // A custom step (the report's own code), every model block (a network call) and every source block.
  for (const type of [
    "custom", "ai_commentary", "annotate",
    "http_json", "http_csv", "rss", "mail_alerts", "workspace_file",
  ]) {
    assert.equal(ALLOWED_BLOCK_TYPES.includes(type), false, `${type} is not allowed`);
    const refused = refusedBlockOf({ blocks: [{ id: "x9", type, settings: {} }] });
    assert.deepEqual(refused, { id: "x9", type }, `${type} is refused, by id and type`);
  }

  // Not a deny-list: a type nobody has written yet is refused too, because it is not ON the list.
  assert.deepEqual(
    refusedBlockOf({ blocks: [{ id: "n1", type: "brand_new_block", settings: {} }] }),
    { id: "n1", type: "brand_new_block" },
    "an unknown type is refused, not run",
  );
});

/* ================================================================================================
 * T8c: THE CASE STUDIES' REMAINING CHART SHAPES — grouped, horizontal, and fold+lookup bars.
 *
 * A live dry run refused 6 case studies: 38 of their 94 charts were shapes `chartConfigFromSpec`
 * (servers/blog/dashboard-publish.js) refused — a GROUPED bar (the same field on `xOffset` and
 * `color`), a bar LYING DOWN (a quantitative x with a nominal y), the same lying down and grouped
 * (`yOffset`), and a FOLDED bar (a `fold` transform plus the `lookup` that gives each folded column the
 * author's name). Each is drawn through the blog renderer's OWN shapes, never approximated:
 *
 *   - a grouped bar is SEVERAL DATASETS on one category axis (Chart.js draws them side by side, which
 *     is exactly Vega-Lite's offset channel — not a stacked bar, which is still refused);
 *   - a bar lying down is the same config with `indexAxis: "y"`; the config's vocabulary does not move:
 *     `xCol` is still the CATEGORY (the axis that carries the labels) and `yCol` the value;
 *   - a fold is the renderer's own `{chart_type: "grouped_bar", x_field, y_fields}` shape, with the
 *     lookup's labels naming the datasets.
 *
 * The rows below are the SHAPE of the run's rows (what the `chart` present block writes inline), built
 * from the stored specs' own field names. Everything still outside the subset — a `stack`, a second
 * group field, a third transform, a lookup that reads a URL — is refused per chart, as before.
 * ============================================================================================== */

const { buildChartJsConfig, renderChart } = await import("../servers/blog/figure-renderer.js");

/** The grouped bar 28 of the refused charts carried: colour and offset name the same field. */
const GROUPED_BAR_SPEC = {
  encoding: {
    color: { field: "network", type: "nominal" },
    x: { field: "need_tier", sort: null, type: "nominal" },
    xOffset: { field: "network", type: "nominal" },
    y: { field: "campus_count", type: "quantitative" },
  },
  mark: { type: "bar" },
  width: "container",
};

/** A bar lying down: the value on x, the category on y, and no offset (one series). */
const HORIZONTAL_BAR_SPEC = {
  encoding: {
    x: { axis: { format: "$,.0f", title: "Campuses" }, field: "campus_count", type: "quantitative" },
    y: { field: "district", sort: null, type: "nominal" },
  },
  mark: { type: "bar" },
  width: "container",
};

/** A bar lying down AND grouped: the offset is `yOffset`, because y is the category axis. */
const HORIZONTAL_GROUPED_SPEC = {
  encoding: {
    color: { field: "Category", type: "nominal" },
    x: { axis: { title: "Amount ($)" }, field: "Title I Budget", type: "quantitative" },
    y: { field: "Campus", sort: null, type: "nominal" },
    yOffset: { field: "Category", type: "nominal" },
  },
  mark: { type: "bar" },
  width: "container",
};

/**
 * The folded bar: two columns folded into `key`/`value`, then a `lookup` that names each folded column.
 * This is the spec `chartSpec({type: "grouped_bar", yLabels})` writes (`servers/shared/chart-spec.js`),
 * which is what the conversion stored for these case studies.
 */
const FOLD_SPEC = {
  encoding: {
    color: { field: "label", title: null, type: "nominal" },
    x: { field: "district", sort: null, type: "nominal" },
    xOffset: { field: "key", type: "nominal" },
    y: { axis: { title: "Dollars per Student" }, field: "value", type: "quantitative" },
  },
  mark: { type: "bar" },
  title: "Per-Pupil Expenditure: Operational and Instructional",
  transform: [
    { as: ["key", "value"], fold: ["operational_ppe", "instructional_ppe"] },
    {
      from: {
        data: {
          values: [
            { key: "operational_ppe", label: "Operational" },
            { key: "instructional_ppe", label: "Instructional" },
          ],
        },
        fields: ["label"],
        key: "key",
      },
      lookup: "key",
    },
  ],
  width: "container",
};

/** A plain bar that carries a tooltip and a fixed mark colour: a PNG has no hover, so the tooltip is ignored. */
const TOOLTIP_SPEC = {
  encoding: {
    tooltip: [
      { field: "district", type: "nominal" },
      { field: "campus_count", format: "$,.0f", type: "quantitative" },
    ],
    x: { field: "district", sort: null, type: "nominal" },
    y: { field: "campus_count", type: "quantitative" },
  },
  mark: { color: "#2563eb", type: "bar" },
  width: "container",
};

/** The rows every shape reads, as the `chart` present block writes them: the columns each spec names. */
const SHAPE_ROWS = [
  {
    district: "Alpha", need_tier: "High", network: "North", campus_count: 4,
    Campus: "Alpha", Category: "Title I", "Title I Budget": 120,
    operational_ppe: 12000, instructional_ppe: 8000,
  },
  {
    district: "Beta", need_tier: "High", network: "South", campus_count: 6,
    Campus: "Alpha", Category: "Title II", "Title I Budget": 80,
    operational_ppe: 15000, instructional_ppe: 9000,
  },
  {
    district: "Gamma", need_tier: "Low", network: "North", campus_count: 9,
    Campus: "Beta", Category: "Title I", "Title I Budget": 200,
    operational_ppe: 13000, instructional_ppe: 8500,
  },
  {
    district: "Delta", need_tier: "Low", network: "South", campus_count: 2,
    Campus: "Beta", Category: "Title II", "Title I Budget": 60,
    operational_ppe: 14000, instructional_ppe: 9500,
  },
];

/** A real PNG of the figure the blog would store, not an empty buffer (or a placeholder). */
function assertPng(png, what) {
  assert.ok(Buffer.isBuffer(png), `${what} renders a PNG buffer`);
  assert.equal(png.subarray(0, 8).toString("latin1"), "\x89PNG\r\n\x1a\n", `${what} is a PNG`);
  assert.ok(png.length > 1000, `${what} renders a non-empty PNG (${png.length} bytes)`);
}

test("(t8c-1) a grouped bar is one dataset per colour value, side by side on one category axis", async () => {
  const mapped = chartConfigFromSpec(GROUPED_BAR_SPEC);
  assert.equal(mapped.refused, undefined, `the stored grouped-bar spec maps: ${mapped.refused}`);
  assert.equal(mapped.config.type, "bar");
  assert.equal(mapped.config.xCol, "need_tier", "the x channel is the category axis");
  assert.equal(mapped.config.yCol, "campus_count", "the y channel is the value");
  assert.equal(mapped.config.groupCol, "network", "the colour field splits the series");
  assert.equal(mapped.config.horizontal, undefined, "an upright bar");

  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.equal(js.type, "bar");
  assert.deepEqual(js.data.labels, ["High", "Low"], "one category axis, one label per x value");
  assert.deepEqual(js.data.datasets.map((d) => d.label), ["North", "South"], "one dataset per colour value");
  assert.deepEqual(
    js.data.datasets.map((d) => d.data),
    [[4, 9], [6, 2]],
    "each dataset carries its own bars: side by side, never stacked",
  );
  assert.equal(js.options.indexAxis, undefined, "a grouped bar is upright, so Chart.js groups on x");
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a grouped bar");
});

test("(t8c-2) a bar lying down is the same bar with indexAxis 'y'; its labels are on the category axis", async () => {
  const mapped = chartConfigFromSpec(HORIZONTAL_BAR_SPEC);
  assert.equal(mapped.refused, undefined, `the horizontal-bar spec maps: ${mapped.refused}`);
  assert.equal(mapped.config.type, "bar");
  assert.equal(mapped.config.horizontal, true, "the bar lies down");
  assert.equal(
    mapped.config.xCol,
    "district",
    "xCol is the CATEGORY axis (the one whose labels the chart carries), so it is the spec's y field",
  );
  assert.equal(mapped.config.yCol, "campus_count", "yCol is the value, so it is the spec's x field");
  assert.equal(mapped.config.groupCol, undefined, "no colour field, no grouping");

  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.equal(js.options.indexAxis, "y", "Chart.js draws the same labels along y");
  assert.deepEqual(js.data.labels, ["Alpha", "Beta", "Gamma", "Delta"], "the categories are still the labels");
  assert.equal(js.data.datasets.length, 1, "one series");
  assert.deepEqual(js.data.datasets[0].data, [4, 6, 9, 2], "one bar per category, of the value");
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a bar lying down");
});

test("(t8c-3) a bar lying down and grouped: one dataset per colour value, along the category axis", async () => {
  const mapped = chartConfigFromSpec(HORIZONTAL_GROUPED_SPEC);
  assert.equal(mapped.refused, undefined, `the horizontal grouped spec maps: ${mapped.refused}`);
  assert.equal(mapped.config.type, "bar");
  assert.equal(mapped.config.horizontal, true, "the bar lies down");
  assert.equal(mapped.config.xCol, "Campus", "the category axis (the spec's y field)");
  assert.equal(mapped.config.yCol, "Title I Budget", "the value (the spec's x field)");
  assert.equal(mapped.config.groupCol, "Category", "the colour field splits the series");

  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.equal(js.options.indexAxis, "y");
  assert.deepEqual(js.data.labels, ["Alpha", "Beta"], "the Campus labels sit on the category axis, now y");
  assert.deepEqual(js.data.datasets.map((d) => d.label), ["Title I", "Title II"], "one dataset per Category");
  assert.deepEqual(js.data.datasets.map((d) => d.data), [[120, 200], [80, 60]], "the budget of each campus, per category");
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a grouped bar lying down");
});

test("(t8c-4) a fold is the renderer's grouped_bar shape, its datasets named by the lookup", async () => {
  const mapped = chartConfigFromSpec(FOLD_SPEC);
  assert.equal(mapped.refused, undefined, `the folded spec maps: ${mapped.refused}`);
  assert.equal(mapped.config.chart_type, "grouped_bar", "the renderer's own grouped shape");
  assert.equal(mapped.config.x_field, "district", "the category axis");
  assert.deepEqual(
    mapped.config.y_fields,
    ["operational_ppe", "instructional_ppe"],
    "the folded columns, in FOLD order",
  );
  assert.equal(mapped.config.type, undefined, "the chart_type/field shapes are the grouped-bar one");
  assert.equal(mapped.config.title, FOLD_SPEC.title, "the chart's title is kept (it is the figure's alt text)");

  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.deepEqual(js.data.labels, ["Alpha", "Beta", "Gamma", "Delta"], "one bar group per district");
  assert.deepEqual(
    js.data.datasets.map((d) => d.label),
    ["Operational", "Instructional"],
    "each dataset is named by the lookup's label for its folded column",
  );
  assert.deepEqual(
    js.data.datasets.map((d) => d.data),
    [[12000, 15000, 13000, 14000], [8000, 9000, 8500, 9500]],
    "the folded columns' values, still wide rows in the data",
  );
  assert.equal(js.options.indexAxis, undefined, "the fold's bar is upright");
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a folded bar");
});

test("(t8c-4b) a fold with no lookup names its datasets by the folded columns themselves", async () => {
  // Without the lookup there is no `label` column: the colour names the fold's own key, as
  // `chartSpec({type: "grouped_bar"})` writes it.
  const spec = {
    ...FOLD_SPEC,
    encoding: { ...FOLD_SPEC.encoding, color: { field: "key", type: "nominal" } },
    transform: [FOLD_SPEC.transform[0]],
  };
  const mapped = chartConfigFromSpec(spec);
  assert.equal(mapped.refused, undefined, `a fold alone maps: ${mapped.refused}`);
  assert.equal(mapped.config.yLabels, undefined, "no lookup, so no renamed datasets");
  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.deepEqual(
    js.data.datasets.map((d) => d.label),
    ["operational_ppe", "instructional_ppe"],
    "with no lookup the column name is the label",
  );
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a folded bar with no lookup");
});

test("(t8c-5) a tooltip is ignored — a PNG has no hover — and the mark's colour is the bar's", async () => {
  const mapped = chartConfigFromSpec(TOOLTIP_SPEC);
  assert.equal(mapped.refused, undefined, `a spec with a tooltip maps: ${mapped.refused}`);
  assert.equal(mapped.config.type, "bar");
  assert.equal(mapped.config.groupCol, undefined, "a tooltip adds no series");
  assert.equal(mapped.config.color, "#2563eb", "the mark's colour is drawn");

  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.equal(js.data.datasets.length, 1, "one series, as without the tooltip");
  assert.equal(js.data.datasets[0].backgroundColor, "#2563eb");
  assert.deepEqual(js.data.datasets[0].data, [4, 6, 9, 2]);
  assertPng(await renderChart({ config: mapped.config, rows: SHAPE_ROWS }), "a bar with a mark colour");
});

test("(t8c-6) an existing config's chart.js options are untouched: no indexAxis, the zero baseline on y", () => {
  // The renderer's output for the configs it already drew must not move: a horizontal chart is a NEW
  // option, never a new shape for an old config.
  const mapped = chartConfigFromSpec(BAR_SPEC);
  assert.equal(mapped.refused, undefined, mapped.refused);
  const js = buildChartJsConfig(mapped.config, [{ District: "Alpha", Econ: 12 }]);
  assert.equal(Object.hasOwn(js.options, "indexAxis"), false, "an upright bar names no indexAxis at all");
  assert.equal(js.options.scales.y.beginAtZero, true, "the value axis still begins at zero");
  assert.equal(Object.hasOwn(js.options.scales.x, "beginAtZero"), false);
});

test("(t8c-7) what the subset still cannot draw is refused per chart, by name", () => {
  const refusals = [
    ["a stacked bar", {
      ...GROUPED_BAR_SPEC,
      encoding: { ...GROUPED_BAR_SPEC.encoding, y: { field: "campus_count", stack: "zero", type: "quantitative" } },
    }, /stack/i],
    ["an offset naming another field than the colour", {
      ...GROUPED_BAR_SPEC,
      encoding: { ...GROUPED_BAR_SPEC.encoding, xOffset: { field: "need_tier", type: "nominal" } },
    }, /xOffset|colour/i],
    ["a fold with a third step", {
      ...FOLD_SPEC,
      transform: [...FOLD_SPEC.transform, { calculate: "datum.value * 2", as: "twice" }],
    }, /transform/i],
    ["a fold after the lookup", {
      ...FOLD_SPEC,
      transform: [FOLD_SPEC.transform[1], FOLD_SPEC.transform[0]],
    }, /transform/i],
    ["a fold whose value column is not on y", {
      ...FOLD_SPEC,
      encoding: { ...FOLD_SPEC.encoding, y: { field: "operational_ppe", type: "quantitative" } },
    }, /fold/i],
    ["a lookup that reads a URL", {
      ...FOLD_SPEC,
      transform: [
        FOLD_SPEC.transform[0],
        { ...FOLD_SPEC.transform[1], from: { ...FOLD_SPEC.transform[1].from, data: { url: "https://example.test/labels.json" } } },
      ],
    }, /lookup|inline/i],
    ["an offset with no colour field", {
      ...GROUPED_BAR_SPEC,
      encoding: { x: GROUPED_BAR_SPEC.encoding.x, xOffset: GROUPED_BAR_SPEC.encoding.xOffset, y: GROUPED_BAR_SPEC.encoding.y },
    }, /colour/i],
    ["an offset on the value axis", {
      ...HORIZONTAL_BAR_SPEC,
      encoding: { ...HORIZONTAL_BAR_SPEC.encoding, xOffset: { field: "district", type: "nominal" } },
    }, /offset/i],
  ];
  for (const [name, spec, shape] of refusals) {
    const mapped = chartConfigFromSpec(spec);
    assert.equal(typeof mapped.refused, "string", `${name} must be refused`);
    assert.match(mapped.refused, shape, `${name}: the reason names what was refused (${mapped.refused})`);
    assert.equal(mapped.config, undefined, `${name} maps to no config`);
  }
});

/**
 * A fake home whose dataset carries every column the five shapes read, and a recipe with one chart block
 * per shape: the whole publish path (recipe run, spec mapping, PNG, body) over the real renderer.
 */
async function makeShapeWorld() {
  const recipe = {
    blocks: [
      { id: "d1", type: "dataset", settings: { database: DATASET, sql: "SELECT * FROM shapes ORDER BY district" } },
      { id: "shape1", type: "chart", settings: { spec: GROUPED_BAR_SPEC } },
      { id: "shape2", type: "chart", settings: { spec: HORIZONTAL_BAR_SPEC } },
      { id: "shape3", type: "chart", settings: { spec: HORIZONTAL_GROUPED_SPEC } },
      { id: "shape4", type: "chart", settings: { spec: FOLD_SPEC } },
      { id: "shape5", type: "chart", settings: { spec: TOOLTIP_SPEC } },
    ],
  };
  const world = await makeWorld({ parts: [recipe] });
  const data = new Database(join(world.home, "data", "projects", String(PROJECT), "databases", DATASET));
  try {
    data.exec(`CREATE TABLE shapes (
      district TEXT, need_tier TEXT, network TEXT, campus_count REAL,
      Campus TEXT, Category TEXT, "Title I Budget" REAL,
      operational_ppe REAL, instructional_ppe REAL
    )`);
    const insert = data.prepare("INSERT INTO shapes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const entry of SHAPE_ROWS) {
      insert.run(
        entry.district, entry.need_tier, entry.network, entry.campus_count,
        entry.Campus, entry.Category, entry["Title I Budget"],
        entry.operational_ppe, entry.instructional_ppe,
      );
    }
  } finally {
    data.close();
  }
  return world;
}

test("(t8c-8) a dry run of a recipe with one chart of each shape refuses nothing and draws five figures", async () => {
  const { home, postId } = await makeShapeWorld();
  const before = dumpDb(home);

  const run = await runCli(["--study", String(STUDY), "--dry-run"], { home });
  assert.equal(run.code, 0, `nothing is refused: ${run.stderr}`);
  assert.doesNotMatch(run.stderr, /cannot be published/, "no chart of the five was refused");
  assert.match(run.stdout, /figures: 5/, `five figures, one per shape: ${run.stdout}`);
  const figures = run.stdout.match(/^Figure figures\/p\d+-[0-9a-f]{16}\.png$/gm) || [];
  assert.equal(figures.length, 5, "one figure per chart, named in the post's own name space");
  for (const line of figures) {
    assert.ok(line.includes(`figures/p${postId}-`), `the figure's digits are the post's id: ${line}`);
  }
  assert.equal(run.puts.length, 0, "a dry run uploads nothing");
  assert.equal(dumpDb(home), before, "and writes nothing at all");
});

test("(t8c-9) an offset on a line or a point is refused: only a bar is drawn with its groups side by side", () => {
  // Vega-Lite has an offset channel on any mark, but this renderer's offset is the GROUPED BAR's group. A
  // line drawn from an offset would silently be a plain grouped line (the offset landing in the colour), so
  // every offset on another mark is refused, naming both the channel and the mark.
  const cases = [
    ["line", { ...LINE_SPEC, encoding: { ...LINE_SPEC.encoding, xOffset: { field: "Organization", type: "nominal" } } }],
    ["point", {
      encoding: {
        color: { field: "network", type: "nominal" },
        x: { field: "campus_count", type: "quantitative" },
        xOffset: { field: "network", type: "nominal" },
        y: { field: "operational_ppe", type: "quantitative" },
      },
      mark: { type: "point" },
    }],
  ];
  for (const [name, spec] of cases) {
    const mapped = chartConfigFromSpec(spec);
    assert.equal(typeof mapped.refused, "string", `a ${name} mark with an xOffset must be refused`);
    assert.match(mapped.refused, /xOffset/, `the reason names the offset (${mapped.refused})`);
    assert.match(mapped.refused, new RegExp(name), `the reason names the mark (${mapped.refused})`);
    assert.equal(mapped.config, undefined, `a ${name} mark with an xOffset maps to no config`);
  }
});

test("(t8c-10) a duplicate lookup key keeps the FIRST row's label, as Vega-Lite's lookup does", () => {
  // The lookup's table is joined on its key: Vega-Lite takes the FIRST matching row, so a later row for the
  // same key never renames the dataset.
  const lookup = FOLD_SPEC.transform[1];
  const spec = {
    ...FOLD_SPEC,
    transform: [
      FOLD_SPEC.transform[0],
      {
        ...lookup,
        from: {
          ...lookup.from,
          data: {
            values: [
              { key: "operational_ppe", label: "Operational" },
              { key: "operational_ppe", label: "Operational (second row)" },
              { key: "instructional_ppe", label: "Instructional" },
            ],
          },
        },
      },
    ],
  };
  const mapped = chartConfigFromSpec(spec);
  assert.equal(mapped.refused, undefined, `the duplicated lookup maps: ${mapped.refused}`);
  assert.deepEqual(mapped.config.yLabels, ["Operational", "Instructional"], "the first row for a key names it");
  const js = buildChartJsConfig(mapped.config, SHAPE_ROWS);
  assert.deepEqual(
    js.data.datasets.map((d) => d.label),
    ["Operational", "Instructional"],
    "the dataset carries the first row's label, never the later duplicate",
  );
});

/* ------------------------------------------------------------------------------------------------
 * Q4 = A: A STUDY WITH NO BLOG POST GETS A NEW DRAFT POST.
 *
 * The creation is the CLI's one write of a NEW `blog_posts` row, and it happens only under `--apply`:
 *   - the row is a DRAFT (`status` is never written: the column default makes it one) and `public`, like the
 *     case-study posts around it, titled with the study's own title and slugged `generateSlug(title)`;
 *   - the post id does not exist until the row does, and a figure is named `p<postId>-…`, so the row is
 *     inserted first, then the figures are PUT, then the body is written, then the study is linked — all in
 *     ONE transaction, so a failure leaves neither a post nor a link;
 *   - the link is `UPDATE … WHERE id = ? AND blog_post_id IS NULL`: if a post was linked meanwhile, the whole
 *     transaction is rolled back and the run refuses (a study never ends up named by two posts);
 *   - `--dry-run` writes nothing and prints the title and slug of the draft it WOULD create.
 * ---------------------------------------------------------------------------------------------- */

/**
 * The one settings table a real `crow.db` always has (`scripts/init-db.js`), added to a scratch home so the
 * blog's own create path reads a table that exists (`blog_author` is absent, so the post has no author).
 *
 * @param {string} home the scratch home `makeWorld` made
 */
function addDashboardSettings(home) {
  const raw = new Database(join(home, "data", "crow.db"));
  try {
    raw.exec(`
      CREATE TABLE IF NOT EXISTS dashboard_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  } finally {
    raw.close();
  }
}

test("(k) --dry-run for a study with no post prints the would-create line and writes nothing", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);
  const before = dumpDb(home);

  const run = await runCli(["--study", String(STUDY), "--dry-run"], { home });
  assert.equal(run.code, 0, run.stderr);
  assert.match(
    run.stdout,
    /would create a new draft post "Chapter X study" \(slug chapter-x-study\)/,
    `the dry run says what it would create: ${run.stdout}`,
  );
  assert.match(run.stdout, /[Nn]othing was written/);

  assert.equal(run.puts.length, 0, "no figure was uploaded (the fake putFigure was never called)");
  assert.equal(row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n, 0, "no post was created");
  assert.equal(
    row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id,
    null,
    "and the study is still unlinked",
  );
  assert.equal(dumpDb(home), before, "no row and no ledger line moved");
});

test("(l) a second --apply on that study REWRITES the post it created (no second post)", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);

  const first = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(first.code, 0, first.stderr);
  const created = row(home, "SELECT * FROM blog_posts ORDER BY id")[0];
  assert.ok(created && created.id > 0, "the first run created the post");

  // A stale body, as if something else had edited the draft since: the second run must replace it in THIS
  // post, not make another one.
  const raw = new Database(join(home, "data", "crow.db"));
  try {
    raw.prepare("UPDATE blog_posts SET content = 'Stale body.' WHERE id = ?").run(created.id);
  } finally {
    raw.close();
  }

  const second = await runCli(["--study", String(STUDY), "--apply"], { home });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`Updated post ${created.id}`), "the second run edits that post");
  assert.equal(/created draft post/.test(second.stdout), false, "and creates nothing");

  const posts = row(home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "still exactly one post");
  assert.equal(posts[0].id, created.id, "the same post");
  assert.equal(posts[0].slug, created.slug, "with the same slug (the study's URL does not move)");
  assert.equal(posts[0].status, "draft", "still a draft");
  assert.equal(posts[0].content.includes("Stale body."), false, "the stale body is gone");
  assert.match(posts[0].content, /Part one words\./, "the body is the rendered dashboards again");
  assert.equal(second.puts.length, 1, "its figure was written again (content-addressed: the same name)");
  assert.ok(
    posts[0].content.includes(`/blog/figures/${second.puts[0].key.slice("figures/".length)}`),
    `the body carries the figure: ${posts[0].content}`,
  );
});

test("(m) a post linked meanwhile is refused: the run's own post is rolled back and the link is left alone", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);

  // Another writer links a post to this study AFTER the run has read the study and BEFORE its own
  // transaction: exactly the window `UPDATE … WHERE blog_post_id IS NULL` exists to close.
  let rival = null;
  const run = await runCli(["--study", String(STUDY), "--apply"], {
    home,
    deps: {
      afterStudyRead: async () => {
        const raw = new Database(join(home, "data", "crow.db"));
        try {
          rival = Number(raw.prepare(
            `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
             VALUES ('linked-by-someone-else', 'chapter x test', 'Linked by someone else.', 'other',
                     'draft', 'public')`,
          ).run().lastInsertRowid);
          raw.prepare("UPDATE data_case_studies SET blog_post_id = ? WHERE id = ?").run(rival, STUDY);
        } finally {
          raw.close();
        }
      },
    },
  });

  assert.equal(run.code, 1, "the run refuses");
  assert.match(
    run.stderr,
    new RegExp(`study ${STUDY} was linked to a blog post while this run was preparing`),
    `the refusal says what happened: ${run.stderr}`,
  );
  assert.equal(/created draft post/.test(run.stdout), false, "no new post was announced");

  const posts = row(home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "the run's own post row was rolled back: only the other writer's post is left");
  assert.equal(posts[0].id, rival, "and it is the other writer's post");
  assert.equal(posts[0].content, "Linked by someone else.", "which the run did not write into");
  assert.equal(posts[0].status, "draft");
  assert.equal(
    Number(row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id),
    rival,
    "the study still names the post the other writer linked",
  );
  // A figure may already have been put before the rollback: that is the acceptable half (an orphan object,
  // never a post without its figures). The DB half is what must be all-or-nothing, and is asserted above.
});

/* ------------------------------------------------------------------------------------------------
 * NEVER HOLD crow.db's WRITE LOCK ACROSS RENDERING OR UPLOADS (reviewer F1).
 *
 * The gateway shares crow.db with busy_timeout 30 s, so every gateway write (bot jobs, report runs, sync,
 * sessions) waits behind a writer that holds the lock. A create-path run used to take `BEGIN IMMEDIATE`
 * BEFORE it rendered and BEFORE it uploaded a single figure, so one 30-40 chart study could stall — and
 * then fail with SQLITE_BUSY — writes it has nothing to do with. The create path is now three short steps:
 * render every PNG to a buffer, INSERT the empty draft, upload the figures (bounded), then write the body
 * and the link in one more short transaction. A failure after the INSERT takes the draft back out.
 * ---------------------------------------------------------------------------------------------- */

/** The table the concurrent writer in (n) writes to: created before a run, so the run only sees an INSERT. */
function addScratchTable(home) {
  const raw = new Database(join(home, "data", "crow.db"));
  try {
    raw.exec("CREATE TABLE IF NOT EXISTS scratch_writes (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)");
  } finally {
    raw.close();
  }
}

/** Poll until `ready()` is true (or the budget runs out), so a test can wait on another promise's state. */
async function until(ready, { tries = 4000, waitMs = 5 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (ready()) return true;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return ready();
}

test("(n) the uploads run with NO transaction open: another writer commits while a figure is pending", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);
  addScratchTable(home);

  let uploading = null;
  let releaseUpload = null;
  const held = new Promise((resolve) => { releaseUpload = resolve; });
  const runPromise = runCli(["--study", String(STUDY), "--apply"], {
    home,
    deps: {
      putFigure: async (key, buffer) => {
        uploading = { key, bytes: Buffer.from(buffer) };
        await held;
      },
      // Generous: the point of this test is the lock, and a stuck upload is (o)'s subject.
      uploadTimeoutMs: 60_000,
    },
  });

  const reached = await until(() => uploading !== null);
  assert.ok(reached && uploading, "the run reached its figure upload (and is waiting on it)");

  // A SECOND CONNECTION, exactly like the gateway: a plain write. Under the old order the publish held
  // `BEGIN IMMEDIATE` here, so this INSERT waited out its busy_timeout and failed with SQLITE_BUSY.
  let writeError = null;
  let scratchId = null;
  const writer = new Database(join(home, "data", "crow.db"));
  try {
    writer.pragma("busy_timeout = 250");
    scratchId = Number(writer.prepare("INSERT INTO scratch_writes (note) VALUES ('while a figure uploads')")
      .run().lastInsertRowid);
  } catch (failure) {
    writeError = failure;
  } finally {
    try { writer.close(); } catch { /* gone */ }
  }

  releaseUpload();
  const run = await runPromise;

  assert.equal(
    writeError,
    null,
    `a concurrent crow.db write was blocked by the publish: ${writeError?.code || writeError?.message}`,
  );
  assert.ok(scratchId, "the concurrent write really landed");
  assert.equal(run.code, 0, `the publish completed after the upload was released: ${run.stderr}`);

  // …and the publish really did finish: the figure was put, the body carries it, the study is linked.
  assert.match(uploading.key, /^figures\/p\d+-[0-9a-f]{16}\.png$/);
  const posts = row(home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "exactly one draft post was created");
  assert.ok(
    posts[0].content.includes(`/blog/figures/${uploading.key.slice("figures/".length)}`),
    `the body carries the uploaded figure: ${posts[0].content}`,
  );
  assert.equal(
    Number(row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id),
    posts[0].id,
    "the study names the new post",
  );
});

test("(o) an upload that never finishes fails the run within its timeout, and the draft it inserted is deleted", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);

  const started = Date.now();
  const runPromise = runCli(["--study", String(STUDY), "--apply"], {
    home,
    deps: {
      // An upload that never answers: the sink is stuck, exactly like an object store that stopped talking.
      putFigure: () => new Promise(() => {}),
      // The seam that keeps this test fast: production's own bound is 10 s.
      uploadTimeoutMs: 60,
    },
  });
  // The run must give up BY ITSELF: a publish that waits on a stuck upload forever is the bug this pins, so
  // the test never awaits it unbounded (a hang here would be a 10-minute suite timeout, not a red).
  const run = await Promise.race([
    runPromise,
    new Promise((resolve) => { setTimeout(() => resolve(null), 5000); }),
  ]);
  const elapsed = Date.now() - started;

  assert.ok(run, `the publish gave up on the stuck upload (${elapsed} ms) instead of hanging`);
  assert.equal(run.code, 1, "the publish is refused");
  assert.match(run.stderr, /could not be stored/, `the refusal says the figure was not stored: ${run.stderr}`);
  assert.ok(elapsed < 5000, `the run gave up on its own (${elapsed} ms), rather than hanging`);
  assert.equal(/created draft post/.test(run.stdout), false, "no post was announced");

  assert.equal(
    row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n,
    0,
    "the empty draft it had inserted was deleted: no blog_posts row is left behind",
  );
  assert.equal(
    row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id,
    null,
    "and the study is still unlinked",
  );
});

test("(p) the link losing the race refuses the run, deletes its own draft, and leaves the other post alone", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);

  // Another writer links a post to this study BETWEEN the insert (step 2) and the link (step 4): the window
  // `UPDATE … WHERE blog_post_id IS NULL` exists to close. `beforeLink` is the test seam that lands there.
  let rival = null;
  const run = await runCli(["--study", String(STUDY), "--apply"], {
    home,
    deps: {
      beforeLink: async () => {
        const raw = new Database(join(home, "data", "crow.db"));
        try {
          rival = Number(raw.prepare(
            `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
             VALUES ('linked-mid-run', 'chapter x test', 'Linked mid-run.', 'other', 'draft', 'public')`,
          ).run().lastInsertRowid);
          raw.prepare("UPDATE data_case_studies SET blog_post_id = ? WHERE id = ?").run(rival, STUDY);
        } finally {
          raw.close();
        }
      },
    },
  });

  assert.equal(run.code, 1, "the run refuses");
  assert.match(
    run.stderr,
    new RegExp(`study ${STUDY} was linked to a blog post while this run was preparing`),
    `the refusal says what happened: ${run.stderr}`,
  );
  assert.equal(/created draft post/.test(run.stdout), false, "no new post was announced");

  const posts = row(home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "the run's own draft was deleted: only the other writer's post is left");
  assert.equal(posts[0].id, rival, "and it is the other writer's post");
  assert.equal(posts[0].content, "Linked mid-run.", "which the run did not write into");
  assert.equal(posts[0].status, "draft", "and it was not published either");
  assert.equal(
    Number(row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id),
    rival,
    "the study still names the post the other writer linked",
  );
  assert.equal(run.puts.length, 1, "its figure was already put (an orphan object, which is acceptable)");
});

/* ------------------------------------------------------------------------------------------------
 * A THROW IN THE NAMING/BODY/UPLOAD STRETCH IS A REFUSAL TOO.
 *
 * The draft is inserted BEFORE the figures are named, the body is sized, the figures are put and the
 * `beforeLink` seam runs, and each of those steps is ordinary code (or a seam) that can THROW. A throw
 * used to escape the create path instead of going through `giveUp`, which left the empty, unlinked draft
 * behind. Every throw in that stretch is now a refusal naming the step, and the draft is deleted exactly
 * as it is for a refusal `giveUp` was called with directly.
 * ---------------------------------------------------------------------------------------------- */

test("(q) a beforeLink seam that THROWS refuses the run and deletes the draft it inserted", async () => {
  const { home } = await makeWorld({ withPost: false });
  addDashboardSettings(home);

  const run = await runCli(["--study", String(STUDY), "--apply"], {
    home,
    deps: {
      beforeLink: async () => { throw new Error("the link seam blew up"); },
    },
  });

  assert.equal(run.code, 1, "the run refuses");
  assert.match(
    run.stderr,
    /failed: the link seam blew up/,
    `the refusal names the step that threw and its message: ${run.stderr}`,
  );
  assert.equal(/created draft post/.test(run.stdout), false, "no new post was announced");

  assert.equal(
    row(home, "SELECT COUNT(*) AS n FROM blog_posts")[0].n,
    0,
    "the empty draft it had inserted was deleted: no blog_posts row is left behind",
  );
  assert.equal(
    row(home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id,
    null,
    "and the study is still unlinked",
  );
  assert.equal(run.puts.length, 1, "its figure was already put (an orphan object, which is acceptable)");
});

/* ================================================================================================
 * T8f: A CHART WITH MORE SERIES THAN THE RENDERER HAS STYLES IS WARNED ABOUT, NEVER REFUSED.
 *
 * The blog renderer tells series apart with a dash, a point shape and a bar fill pattern, and its lists
 * hold SERIES_STYLE_LIMIT entries: past that the styles repeat and the extra series differ by colour only.
 * A publish of a chart with more series than that prints, on stdout and for the BLOG's own renderer only,
 * `warning: figure <n> (<chart title or block id>): <text>` — and publishes anyway (exit 0).
 * ============================================================================================== */

/** The nine group values of the warned chart: one dataset each. */
const NINE_GROUPS = ["g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8", "g9"];

/** A grouped bar over those nine groups: more series than the renderer has styles. */
const NINE_SERIES_SPEC = {
  title: "Nine groups",
  encoding: {
    color: { field: "group_name", type: "nominal" },
    x: { field: "district", sort: null, type: "nominal" },
    xOffset: { field: "group_name", type: "nominal" },
    y: { field: "value", type: "quantitative" },
  },
  mark: { type: "bar" },
};

/** A recipe whose one chart block draws the nine-series bar from the dataset's own table. */
function nineSeriesRecipe() {
  return {
    blocks: [
      {
        id: "d1",
        type: "dataset",
        settings: {
          database: DATASET,
          sql: "SELECT district, group_name, value FROM many_series ORDER BY district, group_name",
        },
      },
      { id: "c9", type: "chart", settings: { spec: NINE_SERIES_SPEC } },
    ],
  };
}

/** The rows the nine-series chart reads, in the fake home's own dataset file. */
async function addNineSeriesTable(home) {
  const data = new Database(join(home, "data", "projects", String(PROJECT), "databases", DATASET));
  try {
    data.exec("CREATE TABLE many_series (district TEXT, group_name TEXT, value REAL)");
    const insert = data.prepare("INSERT INTO many_series VALUES (?, ?, ?)");
    for (const [district, base] of [["Alpha", 3], ["Beta", 6], ["Gamma", 2]]) {
      NINE_GROUPS.forEach((group, index) => insert.run(district, group, base + index));
    }
  } finally {
    data.close();
  }
}

test("(t8f) a dry run of a nine-series chart prints the style warning and still exits 0", async () => {
  const world = await makeWorld({ parts: [nineSeriesRecipe()] });
  await addNineSeriesTable(world.home);
  const before = dumpDb(world.home);
  const { SERIES_STYLE_LIMIT } = await import("../servers/blog/figure-renderer.js");
  assert.equal(SERIES_STYLE_LIMIT, 8, "the renderer tells eight series apart");

  const run = await runCli(["--study", String(STUDY), "--dry-run"], { home: world.home });
  assert.equal(run.code, 0, `a warning never refuses the publish: ${run.stderr}`);
  assert.equal(run.stderr, "", "the warning is a note on stdout, not an error");

  const warnings = run.stdout.split("\n").filter((text) => text.startsWith("warning: figure"));
  assert.equal(warnings.length, 1, `exactly one warning line (${warnings.join(" | ")})`);
  assert.match(
    warnings[0],
    /^warning: figure 1 \(Nine groups\): this chart has 9 series; series 9 and later repeat an earlier style, so they differ by colour only/,
    warnings[0],
  );
  assert.ok(
    warnings[0].includes(`series ${SERIES_STYLE_LIMIT + 1} and later`),
    "and it names the first series whose style repeats",
  );
  assert.match(run.stdout, /figures?: 1/, "the warned chart was still drawn and counted");
  assert.equal(run.puts.length, 0, "a dry run uploads nothing");
  assert.equal(dumpDb(world.home), before, "and writes nothing at all");

  // An INJECTED renderer is not the blog's own, so nothing is asked of it and nothing is printed.
  const injected = await runCli(["--study", String(STUDY), "--dry-run"], {
    home: world.home,
    deps: { renderChart: async () => Buffer.from("\x89PNG\r\n\x1a\n", "latin1") },
  });
  assert.equal(injected.code, 0, injected.stderr);
  assert.equal(
    /^warning: figure/m.test(injected.stdout),
    false,
    `no warning for a renderer the blog does not own: ${injected.stdout}`,
  );
});

test("(t8f-b) a chart with no more series than styles prints no warning at all", async () => {
  const { home } = await makeWorld();
  const run = await runCli(["--study", String(STUDY), "--dry-run"], { home });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(/^warning: figure/m.test(run.stdout), false, run.stdout);
  assert.match(run.stdout, /figures?: 1/, "the single-series figure was drawn");
});

test("(t8f-c) an --apply create of a nine-series chart warns exactly once and still creates the draft", async () => {
  // The create path DRAWS every figure once (step 7a, `deferFigures`) and only NAMES them once the post id
  // exists: the warning must not be printed a second time by the naming step, and it must not help itself to
  // a figure it has not drawn.
  const world = await makeWorld({ withPost: false, parts: [nineSeriesRecipe()] });
  await addNineSeriesTable(world.home);
  addDashboardSettings(world.home);

  const run = await runCli(["--study", String(STUDY), "--apply"], { home: world.home });
  assert.equal(run.code, 0, `a warning never refuses the create: ${run.stderr}`);
  assert.equal(run.stderr, "", "the warning is a note on stdout, not an error");

  const warnings = run.stdout.split("\n").filter((text) => text.startsWith("warning: figure"));
  assert.equal(
    warnings.length,
    1,
    `the chart was drawn once, so exactly one warning (${warnings.join(" | ")})`,
  );
  assert.match(
    warnings[0],
    /^warning: figure 1 \(Nine groups\): this chart has 9 series;/,
    warnings[0],
  );

  const posts = row(world.home, "SELECT * FROM blog_posts ORDER BY id");
  assert.equal(posts.length, 1, "the draft post was still created");
  assert.equal(posts[0].status, "draft", "and it is a DRAFT, never published");
  assert.match(posts[0].content, /<figure class="crow-chart">/, "the warned chart was drawn into the body");
  assert.equal(run.puts.length, 1, "its one figure was uploaded");
  assert.equal(
    Number(row(world.home, "SELECT blog_post_id FROM data_case_studies WHERE id = ?", [STUDY])[0].blog_post_id),
    posts[0].id,
    "and the study names the new post",
  );
});
