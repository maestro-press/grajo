// The data-dashboard add-on's three case-study tools are POINTERS now, not writers (plan 64/T6): case
// studies moved to Crow's dashboards, whose tools live on the reports door
// (`crow_dashboard_create`, `crow_dashboard_update`, `crow_dashboard_run`, `crow_dashboard_list`).
//
// Why the tools stay registered at all: a bot definition or a skill that still names one must get a plain
// sentence instead of "unknown tool". They keep the `crow_data_case_study_*` names and the argument shapes
// they always had, and they write NOTHING: no `data_case_studies` row, no section, no `blog_posts` post, no
// storage read and no artifact.
//
// What this file pins:
//   - each tool answers the one fixed pointer sentence, with `isError` false;
//   - every row count is unchanged, and the seeded case study (its `blog_post_id` and `updated_at`
//     included) is byte for byte what it was;
//   - a case study with a CHART section — the exact shape `crow_data_case_study_publish` used to render
//     into <figure> HTML and upload to Shared Storage — still writes no post and no figure;
//   - an id that does not exist answers the same sentence: the retired tools read no row at all;
//   - `crow_data_write` stays disabled (its own refusal), and the retired tools keep their input schemas,
//     so an old caller is not answered with a validation error either.
//
// Harness: a scratch HOME / data dir set BEFORE any app import (several modules resolve paths from
// homedir() at call time), a real crow.db from scripts/init-db.js, and the bundle's own server factory
// wired over the SDK's in-memory transport.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const ROOT = join(import.meta.dirname, "..");
const HOME = mkdtempSync(join(tmpdir(), "crow-dd-casestudy-"));
const DATA = join(HOME, "data");
mkdirSync(DATA, { recursive: true });
process.env.HOME = HOME;
process.env.CROW_HOME = join(HOME, ".crow");
process.env.CROW_DATA_DIR = DATA;
process.env.CROW_DB_PATH = join(DATA, "crow.db");
mkdirSync(process.env.CROW_HOME, { recursive: true });
after(() => rmSync(HOME, { recursive: true, force: true }));

execFileSync(process.execPath, ["scripts/init-db.js"], { cwd: ROOT, env: process.env, stdio: "pipe" });
const CORE = join(DATA, "crow.db");

const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { createDataDashboardServer } = await import("../bundles/data-dashboard/server/server.js");

/** The one sentence the three retired tools answer, byte for byte (owner-approved wording). */
const POINTER = "Case studies moved to dashboards: use crow_dashboard_create, crow_dashboard_update, "
  + "crow_dashboard_run and crow_dashboard_list.";

const TOOLS = ["crow_data_case_study_create", "crow_data_case_study_publish", "crow_data_case_study_rerender_figures"];

const text = (r) => (r.content || []).map((c) => c.text).join("\n");

function raw() { return new Database(CORE); }

/** A project row to hang the seeded case study on. */
function projectId() {
  const d = raw();
  try {
    const row = d.prepare("SELECT id FROM project_spaces LIMIT 1").get();
    if (row) return row.id;
    return Number(d.prepare("INSERT INTO project_spaces (name, slug, type) VALUES ('t', 't-proj', 'data_connector')").run().lastInsertRowid);
  } finally { d.close(); }
}

/**
 * One case study the old tools would have written to: a text section and a CHART section, the shape
 * `crow_data_case_study_publish` used to render (figure HTML, PNG upload) and `_rerender_figures` re-rendered.
 */
function seedCaseStudy() {
  const d = raw();
  try {
    const id = Number(d.prepare(
      "INSERT INTO data_case_studies (project_id, title, description, updated_at) VALUES (?, 'Old case study', 'kept', '2026-01-01 00:00:00')",
    ).run(projectId()).lastInsertRowid);
    d.prepare(
      "INSERT INTO data_case_study_sections (case_study_id, section_type, sort_order, title, content) VALUES (?, 'text', 0, 'Intro', 'Old words')",
    ).run(id);
    d.prepare(
      "INSERT INTO data_case_study_sections (case_study_id, section_type, sort_order, title, sql, config) VALUES (?, 'chart', 1, 'Chart', 'SELECT 1 AS n', '{}')",
    ).run(id);
    return id;
  } finally { d.close(); }
}

/** Every row count these tools could have moved, plus the seeded study's own fingerprint. */
function snapshot() {
  const d = raw();
  try {
    const n = (sql) => Number(d.prepare(sql).get().n);
    const study = d.prepare("SELECT id, title, description, blog_post_id, updated_at FROM data_case_studies ORDER BY id").all();
    const posts = d.prepare("SELECT COUNT(*) n FROM blog_posts").get().n;
    return {
      studies: n("SELECT COUNT(*) n FROM data_case_studies"),
      sections: n("SELECT COUNT(*) n FROM data_case_study_sections"),
      posts: Number(posts),
      study,
    };
  } finally { d.close(); }
}

async function connect() {
  const server = await createDataDashboardServer(CORE);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "data-dashboard-case-study-test", version: "0" });
  await client.connect(ct);
  return client;
}

test("each case-study tool answers the pointer sentence and writes nothing", async () => {
  const client = await connect();
  const id = seedCaseStudy();
  const before = snapshot();

  for (const name of TOOLS) {
    // The argument shapes are unchanged, so an old caller reaches the sentence instead of a validation
    // error: the tool refuses to WRITE, it does not refuse to be called.
    const r = await client.callTool({
      name,
      arguments: name === "crow_data_case_study_create"
        ? {
          title: "A new case study", description: "never written",
          sections: [{ section_type: "text", title: "Intro", content: "never written" }],
        }
        : { case_study_id: id, overwrite: true, force: true },
    });
    assert.equal(r.isError, undefined, `${name} answered an error`);
    assert.equal(text(r), POINTER, name);
  }

  assert.deepEqual(snapshot(), before, "no case study, section or blog post moved");
}, { timeout: 60_000 });

test("publish and rerender touch no storage and make no figure", async () => {
  const client = await connect();
  const id = seedCaseStudy();
  const before = snapshot();
  // No Shared Storage is configured in this scratch home at all: the old publish path would have tried
  // to render and upload, and either thrown or left an object behind. The pointer resolves before any of
  // that, so the same rows come back.
  for (const name of ["crow_data_case_study_publish", "crow_data_case_study_rerender_figures"]) {
    const r = await client.callTool({ name, arguments: { case_study_id: id, force: true, overwrite: true } });
    assert.equal(text(r), POINTER, name);
  }
  const after = snapshot();
  assert.deepEqual(after, before);
  const study = after.study.find((row) => row.id === id);
  assert.equal(study.blog_post_id, null, "no blog post was linked");
  assert.equal(study.updated_at, "2026-01-01 00:00:00", "the study row was not even stamped");
}, { timeout: 60_000 });

test("an id that does not exist answers the same sentence: no row is read at all", async () => {
  const client = await connect();
  const before = snapshot();
  for (const id of [999_999, 12_345_678]) {
    for (const name of ["crow_data_case_study_publish", "crow_data_case_study_rerender_figures"]) {
      const r = await client.callTool({ name, arguments: { case_study_id: id } });
      assert.equal(text(r), POINTER, `${name} on id ${id}`);
    }
  }
  assert.deepEqual(snapshot(), before);
}, { timeout: 60_000 });

test("crow_data_write stays disabled, and the retired tools are still served by name", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of TOOLS) assert.ok(byName.has(name), `${name} is still registered`);

  const before = snapshot();
  const r = await client.callTool({
    name: "crow_data_write", arguments: { backend_id: 1, sql: "CREATE TABLE pwned (x)" },
  });
  assert.equal(r.isError, true, "crow_data_write is still disabled");
  assert.match(text(r), /disabled/);
  assert.deepEqual(snapshot(), before, "and it still writes nothing");
}, { timeout: 60_000 });