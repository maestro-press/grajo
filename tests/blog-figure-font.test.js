/**
 * Blog figures draw their text with a REAL font — and refuse to draw at all when the box has none.
 *
 * THE BUG THIS FILE PINS (live, 2026-12-07): `servers/blog/figure-renderer.js` draws with chart.js on
 * `@napi-rs/canvas`, whose skia resolves chart.js's default family string
 * (`"Helvetica Neue", "Helvetica", "Arial", sans-serif`) and even a bare `sans-serif` to a family that
 * carries no Latin glyphs. Every figure the case-study republish wrote (94 PNGs) showed ALL text — axis
 * ticks, category labels, the legend, the title — as empty boxes. On the same host,
 * `24px Liberation Sans` and `24px DejaVu Sans` draw correct text, so the renderer now picks a family it
 * KNOWS is installed (exact match against `GlobalFonts.families`) from a fixed preference list, and refuses
 * with `NO_FIGURE_FONT` rather than silently drawing boxes when none of them is there.
 *
 * The glyph test below is the direct evidence: with boxes, "AAAA" and "BBBB" render the SAME ink. With a
 * real font they cannot. `sans-serif` is recorded (not asserted) so the host bug stays documented on a host
 * that has it, without making this suite depend on one that does.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import Chart from "chart.js/auto";
import Database from "better-sqlite3";

import {
  FIGURE_FONT_PREFERENCES,
  figureFontFamily,
  figureFontFamilyCss,
  setFigureFontFamilies,
  buildChartJsConfig,
  renderChart,
  renderMap,
} from "../servers/blog/figure-renderer.js";

import {
  REPORTS_COMMENT_WINDOW_COLUMN, REPORTS_DDL, REPORTS_RUNS_DDL, REPORTS_SEND_DDL,
} from "../servers/shared/reports-schema.js";
import { initDataDashboardTables } from "../bundles/data-dashboard/server/init-tables.js";
import { createReport } from "../servers/gateway/reports/store.js";
import { ownerSaveRecipe } from "../servers/gateway/reports/approvals.js";
import { createDbClient } from "../servers/db.js";
import { conversionLedgerPathOf, ledgerKeyOf } from "../scripts/data-dashboard/apply-case-studies.mjs";
import { main } from "../scripts/data-dashboard/publish-dashboard-post.mjs";
import { renderDashboardBody } from "../servers/blog/dashboard-publish.js";

const dirs = [];
after(() => {
  for (const dir of dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
});

/** A directory this test owns, removed afterwards. Never named like a real `.crow*` home. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "crow-blog-figure-font-"));
  dirs.push(dir);
  return dir;
}

/** Is `code` an Error carrying the renderer's no-font refusal? */
function isNoFontError(code, message) {
  return code === "NO_FIGURE_FONT" && /Liberation Sans/.test(message) && /DejaVu Sans/.test(message);
}

/* ------------------------------------------------------------------------------------ the family */

test("(a) figureFontFamily() is an INSTALLED family on the fixed preference list", () => {
  assert.deepEqual(
    [...FIGURE_FONT_PREFERENCES],
    ["Liberation Sans", "DejaVu Sans", "Noto Sans", "Arial", "Helvetica"],
    "the preference list is fixed, best Latin coverage first",
  );

  const family = figureFontFamily();
  const installed = new Set(GlobalFonts.families.map((entry) => entry.family));
  assert.ok(installed.has(family), `${family} is a family @napi-rs/canvas really has`);
  assert.ok(FIGURE_FONT_PREFERENCES.includes(family), `${family} is on the preference list`);
  assert.equal(GlobalFonts.has(family), true, "and the canvas agrees it exists");
  assert.equal(figureFontFamily(), family, "it is computed once and cached");
});

test("(b) the FIRST preference that is installed wins, and a CSS font string quotes it", () => {
  const restore = setFigureFontFamilies(["Helvetica", "DejaVu Sans"]);
  try {
    assert.equal(figureFontFamily(), "DejaVu Sans", "DejaVu Sans is preferred over Helvetica");
    assert.equal(figureFontFamilyCss(), '"DejaVu Sans"', "the CSS font string quotes the family name");
  } finally {
    restore();
  }
  const family = figureFontFamily();
  assert.ok(GlobalFonts.families.some((entry) => entry.family === family), "the real list is back");
  assert.equal(figureFontFamilyCss(), `"${family}"`, "and so is its quoted CSS form");
});

test("(c) every font the renderer builds names the chosen family (and Chart's default is it)", () => {
  const family = figureFontFamily();
  assert.equal(
    Chart.defaults.font.family,
    family,
    "Chart.defaults.font.family is the chosen family once the module has loaded",
  );

  const js = buildChartJsConfig(
    { type: "bar", xCol: "district", yCol: "value", title: "Austin ISD 123" },
    [{ district: "Alpha", value: 3 }],
  );
  assert.equal(js.options.plugins.title.font.family, family, "the title's font");
  assert.equal(js.options.plugins.legend.labels.font.family, family, "the legend's font");
  assert.equal(js.options.scales.x.ticks.font.family, family, "the x ticks' font");
  assert.equal(js.options.scales.y.ticks.font.family, family, "the y ticks' font");

  // A chart with NO title still names the family everywhere it draws text.
  const bare = buildChartJsConfig({ type: "bar", xCol: "district", yCol: "value" }, [{ district: "Alpha", value: 3 }]);
  assert.equal(bare.options.plugins.title.display, false, "no title to draw");
  assert.equal(bare.options.plugins.legend.labels.font.family, family);
  assert.equal(bare.options.scales.x.ticks.font.family, family);
  assert.equal(bare.options.scales.y.ticks.font.family, family);
});

/* ------------------------------------------------------------------------------------- the glyphs */

/** A canvas tinted with `text`, as raw RGBA pixels. */
function inkOf(text, cssFont, width = 220, height = 56) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#000000";
  ctx.font = cssFont;
  ctx.textBaseline = "top";
  ctx.fillText(text, 4, 4);
  return Buffer.from(ctx.getImageData(0, 0, width, height).data);
}

/** How many pixels are substantially dark (real glyph ink, not an antialiased edge). */
function darkPixels(rgba) {
  let count = 0;
  for (let index = 0; index < rgba.length; index += 4) {
    if (rgba[index] < 96 && rgba[index + 1] < 96 && rgba[index + 2] < 96) count += 1;
  }
  return count;
}

test("(d) the chosen family draws REAL glyphs: AAAA and BBBB leave different ink", (t) => {
  const family = figureFontFamily();
  const css = `24px "${family}"`;

  const aaaa = inkOf("AAAA", css);
  const bbbb = inkOf("BBBB", css);

  assert.ok(darkPixels(aaaa) > 200, `${family} inks real glyphs (${darkPixels(aaaa)} dark pixels)`);
  assert.ok(darkPixels(bbbb) > 200, `${family} inks real glyphs for BBBB (${darkPixels(bbbb)} dark pixels)`);
  assert.equal(
    aaaa.equals(bbbb),
    false,
    `"AAAA" and "BBBB" must differ with ${family}; identical ink is the empty-box (tofu) pattern the`
      + " figures shipped with",
  );

  // The label a figure really carries (a district name and a number) also inks as text.
  const district = inkOf("Austin ISD 123", css);
  assert.ok(
    darkPixels(district) > 500,
    `"Austin ISD 123" inks real text with ${family} (${darkPixels(district)} dark pixels)`,
  );
  t.diagnostic(`"Austin ISD 123" in ${family}: ${darkPixels(district)} dark pixels`);

  // RECORDED, NOT ASSERTED: on the host where the bug was found `sans-serif` draws boxes (identical ink).
  // A host with a working generic alias is fine too; this line is evidence, not a contract.
  const sansA = inkOf("AAAA", "24px sans-serif");
  const sansB = inkOf("BBBB", "24px sans-serif");
  t.diagnostic(
    `24px sans-serif on this host: AAAA and BBBB ${sansA.equals(sansB) ? "are IDENTICAL (boxes)" : "differ (glyphs)"}`
      + `; ${family} differs either way`,
  );
});

test("(g) a rendered chart's OWN text is glyphs: the label 'AAAA' and the label 'BBBB' make different PNGs", async () => {
  // The end-to-end form of (d): chart.js turns the config's `font.family` into its own CSS font string and
  // draws the ticks and labels with it. With boxes those two charts are byte-for-byte the same picture.
  const render = (label) => renderChart({
    config: { type: "bar", xCol: "district", yCol: "value" },
    rows: [{ district: label, value: 3 }, { district: `${label}2`, value: 5 }],
    width: 420,
    height: 320,
  });
  const aaaa = await render("AAAA");
  const bbbb = await render("BBBB");
  assert.equal(aaaa.subarray(0, 8).toString("latin1"), "\x89PNG\r\n\x1a\n", "a real PNG is rendered");
  assert.equal(
    aaaa.equals(bbbb),
    false,
    `the chart's own labels are drawn with ${figureFontFamily()}; identical PNGs would mean empty boxes`,
  );
});

/* ---------------------------------------------------------------------------- no font installed */

test("(e) with no preference installed the renderer REFUSES (NO_FIGURE_FONT), never draws boxes", async () => {
  const restore = setFigureFontFamilies([]);
  try {
    assert.throws(
      () => figureFontFamily(),
      (error) => isNoFontError(error?.code, String(error?.message)),
      "figureFontFamily throws a NO_FIGURE_FONT error naming the preference list",
    );

    await assert.rejects(
      renderChart({
        config: { type: "bar", xCol: "district", yCol: "value" },
        rows: [{ district: "Alpha", value: 3 }],
      }),
      (error) => isNoFontError(error?.code, String(error?.message)),
      "renderChart refuses",
    );
    await assert.rejects(
      renderChart({ config: {}, rows: [] }),
      (error) => isNoFontError(error?.code, String(error?.message)),
      "the placeholder path refuses too (it draws text as well)",
    );
    await assert.rejects(
      renderMap({
        config: {},
        geojson: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: null }] },
      }),
      (error) => isNoFontError(error?.code, String(error?.message)),
      "renderMap refuses before it shells out to matplotlib",
    );

    // A family that IS installed but is not on the list is not a figure font either (a font with no Latin
    // coverage is exactly the bug).
    setFigureFontFamilies(["Brave Bird Glyphs"]);
    assert.throws(
      () => figureFontFamily(),
      (error) => isNoFontError(error?.code, String(error?.message)),
      "a family outside the list is refused",
    );

    // The body builder turns that throw into a refusal naming the BLOCK, so a publish writes nothing at all
    // (an injected renderer that throws any other way is refused the same way).
    const spec = {
      mark: { type: "bar" },
      encoding: {
        x: { field: "District", type: "nominal" },
        y: { field: "Econ", type: "quantitative" },
      },
    };
    const rendered = await renderDashboardBody({
      sections: [{ type: "chart", blockId: "c1", markdown: `\`\`\`vega-lite\n${JSON.stringify(spec)}\n\`\`\`` }],
      postId: 3,
      renderChart,
      putFigure: async () => { throw new Error("no figure may be written"); },
    });
    assert.equal(rendered.ok, false, "the body is refused");
    assert.equal(rendered.blockId, "c1", "the refusal names the block");
    assert.match(rendered.reason, /No figure font/, `and the missing font: ${rendered.reason}`);
    assert.match(rendered.reason, /Liberation Sans/, "naming the families it looked for");
  } finally {
    restore();
  }
  assert.ok(GlobalFonts.families.some((entry) => entry.family === figureFontFamily()), "the real choice is back");
});

/* ---------------------------------------------------- a republish dry run refuses and writes nothing */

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

/** The blog's own `blog_posts` DDL (scripts/init-db.js). */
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

const PROJECT = 7;
const STUDY = 7;
const DATASET = "tea_data.db";
const POST_BODY = "The old body.";

/**
 * A fake Crow home with this instance's own crow.db, the reports schema, the data-dashboard's case-study
 * tables, one project and its dataset, one DRAFT post, and one owner-saved dashboard recipe with a chart
 * (the shape `convert-case-studies --apply` leaves behind). Nothing here opens a real `~/.crow*` path.
 */
async function makeChartWorld() {
  const home = scratch();
  mkdirSync(join(home, "data"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  const key = { v: 1, id: "0123456789abcdef", key: randomBytes(32).toString("base64") };
  writeFileSync(join(home, "secrets", "keychain.key"), `${JSON.stringify(key)}\n`, { mode: 0o600 });

  const databases = join(home, "data", "projects", String(PROJECT), "databases");
  mkdirSync(databases, { recursive: true });
  const data = new Database(join(databases, DATASET));
  try {
    data.exec("CREATE TABLE stats (District TEXT, Econ REAL)");
    const insert = data.prepare("INSERT INTO stats (District, Econ) VALUES (?, ?)");
    for (const [district, econ] of [["Austin ISD", 12], ["Beta", 30], ["Gamma", 21]]) insert.run(district, econ);
  } finally {
    data.close();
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
      CREATE TABLE IF NOT EXISTS schedules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    `);
    raw.exec(BLOG_POSTS_DDL);
    raw.exec(REPORTS_DDL);
    raw.exec(REPORTS_COMMENT_WINDOW_COLUMN.ddl);
    raw.exec(REPORTS_RUNS_DDL);
    raw.exec(REPORTS_SEND_DDL);
    await initDataDashboardTables(asyncShim(raw));
    raw.prepare("INSERT INTO project_spaces (id, slug, name) VALUES (?, ?, ?)").run(PROJECT, "tea", "Tea");
    const postId = Number(raw.prepare(
      `INSERT INTO blog_posts (slug, title, content, excerpt, status, visibility)
       VALUES ('chapter-x-test', 'Chapter X', ?, 'old', 'draft', 'public')`,
    ).run(POST_BODY).lastInsertRowid);
    raw.prepare("INSERT INTO data_case_studies (id, project_id, title, blog_post_id) VALUES (?, ?, ?, ?)")
      .run(STUDY, PROJECT, "Chapter X study", postId);
  } finally {
    raw.close();
  }

  const recipe = {
    blocks: [
      { id: "t1", type: "text", settings: { content: "Part one words." } },
      {
        id: "d1",
        type: "dataset",
        settings: { database: DATASET, sql: "SELECT District, Econ FROM stats ORDER BY District" },
      },
      {
        id: "c1",
        type: "chart",
        settings: {
          spec: {
            $schema: "https://vega.github.io/schema/vega-lite/v5.json",
            encoding: {
              x: { field: "District", sort: null, type: "nominal" },
              y: { field: "Econ", type: "quantitative" },
            },
            mark: { type: "bar" },
            width: "container",
          },
        },
      },
    ],
  };

  const seed = Buffer.from(key.key, "base64");
  const db = createDbClient(join(home, "data", "crow.db"));
  let reportId;
  try {
    const report = await createReport(db, {
      projectId: PROJECT, owner: "owner", botId: null, title: "Part 1", deliveryMode: "dashboard",
    });
    const saved = await ownerSaveRecipe(db, { loadSeed: async () => seed }, {
      reportId: report.id, recipe, actor: { kind: "owner" },
    });
    assert.equal(saved.authorSealed, true, "the saved revision carries the owner's seal (the preview gate)");
    reportId = report.id;
  } finally {
    db.close();
  }

  writeFileSync(
    conversionLedgerPathOf(home),
    `${JSON.stringify({
      v: 1,
      studies: {
        [ledgerKeyOf(STUDY, null)]: { studyId: STUDY, reportId, rev: 1, convertedAt: "2026-12-07T00:00:00.000Z" },
      },
    })}\n`,
    { mode: 0o600 },
  );
  return { home, reportId };
}

/** One row, read only. */
function row(home, sql, args = []) {
  const raw = new Database(join(home, "data", "crow.db"), { readonly: true });
  try {
    return raw.prepare(sql).all(...args);
  } finally {
    raw.close();
  }
}

/** Everything this publish could write, as text (the before/after). */
function dumpDb(home) {
  return JSON.stringify({
    posts: row(home, "SELECT * FROM blog_posts ORDER BY id"),
    studies: row(home, "SELECT * FROM data_case_studies ORDER BY id"),
    reports: row(home, "SELECT id, status, recipe_rev, updated_at FROM reports ORDER BY id"),
    ledger: readFileSync(conversionLedgerPathOf(home), "utf8"),
  });
}

/** Run `fn` with the instance paths pointed at `home`, restoring exactly what was there afterwards. */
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

function capture() {
  let text = "";
  return { stream: { write: (chunk) => { text += chunk; return true; } }, text: () => text };
}

test("(f) a republish --dry-run with a chart refuses when no figure font exists, and writes nothing", async () => {
  const { home } = await makeChartWorld();
  const before = dumpDb(home);
  const puts = [];
  const stdout = capture();
  const stderr = capture();

  const restore = setFigureFontFamilies([]);
  let code;
  try {
    code = await withHome(home, () => main({
      argv: ["--study", String(STUDY), "--dry-run"],
      stdout: stdout.stream,
      stderr: stderr.stream,
      deps: { putFigure: async (key, buffer) => { puts.push({ key, bytes: Buffer.from(buffer) }); } },
    }));
  } finally {
    restore();
  }

  assert.equal(code, 1, `the publish is refused (stdout: ${stdout.text()})`);
  const first = stderr.text().trim().split("\n")[0];
  assert.match(first, /NO_FIGURE_FONT|No figure font/, `the refusal says a figure font is missing: ${first}`);
  assert.match(first, /Liberation Sans/, `naming the families it looked for: ${first}`);
  assert.match(first, /DejaVu Sans/, `all of them: ${first}`);
  assert.match(stderr.text(), /Nothing was written\./, `and that nothing was written: ${stderr.text()}`);
  assert.equal(
    stdout.text(),
    "",
    "the font is asked BEFORE any recipe runs or any dashboard is named, so the publish did nothing at all",
  );

  assert.equal(puts.length, 0, "no figure was written");
  assert.equal(dumpDb(home), before, "no row and no ledger line moved");
  assert.equal(
    row(home, "SELECT content FROM blog_posts")[0].content,
    POST_BODY,
    "the post was not touched",
  );
});