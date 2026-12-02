/**
 * The project home's Needs-you lane: a WAITING session's row reads the same
 * title rule as a session card — its label, else the first message its
 * transcript starts with, else "Untitled session" (html.js falls back to that).
 * Owner report (phone screenshots, 2026-10-30): a waiting session with no name
 * read "Untitled session" while its transcript held a first message, because
 * the lane's titles came from a label-only map.
 *
 * Real init-db'd scratch crow.db (CROW_DATA_DIR, so nothing can touch a real
 * ~/.crow) and a fake engine seam — no pi is spawned, no model is called.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "project-home-needstitle-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
delete process.env.CROW_DB_PATH;
// The Needs-you lane reads the instance's tasks store: none here, so the lane
// is the waiting sessions alone (needs-you.js's "No tasks.db" path).
process.env.CROW_TASKS_DB_PATH = join(dir, "no-tasks-here.db");
const DB_FILE = join(dir, "crow.db");
const REPO = new URL("..", import.meta.url).pathname;

const PERCH_BOT = { gateways: [{ type: "perch" }], models: { default: "local/qwen" } };
const SIDS = {
  unnamed: "perchlive-aaaabbbb",
  named: "perchlive-ccccdddd",
  nofile: "perchlive-eeeef1f1",
};

let projectId, db, loadProjectHome;

function transcript(sessionId, text) {
  const sdir = join(dir, "sessions-" + sessionId);
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, "2026-10-29T10-00-00-000Z_" + sessionId + ".jsonl"), [
    JSON.stringify({ type: "session", id: sessionId }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }),
  ].join("\n") + "\n");
  return sdir;
}

/** The engine's fixture: all three sessions are waiting on a person. */
const engine = {
  list: async () => Object.values(SIDS).map((sid) => ({ sessionId: sid, botId: "filer", state: "waiting", pendingUi: { kind: "ask" } })),
};

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env }, stdio: "pipe", cwd: REPO });
  const c = new Database(DB_FILE);
  projectId = Number(c.prepare("INSERT INTO project_spaces (slug, name, type, status, archived_at, tasks_db_uri) VALUES (?,?,?,?,?,?)")
    .run("titles", "Titles", "general", "active", null, null).lastInsertRowid);
  c.prepare("INSERT INTO pi_bot_defs (bot_id, display_name, definition, enabled, project_id) VALUES (?,?,?,1,?)")
    .run("filer", "Filer", JSON.stringify(PERCH_BOT), projectId);
  const sess = c.prepare("INSERT INTO bot_sessions (bot_id, kind, status, gateway_thread_id, label, pi_session_dir, pi_session_id, project_id) VALUES (?,?,?,?,?,?,?,?)");
  const file = c.prepare("INSERT INTO shell_items (item_kind, item_ref, project_id, set_by) VALUES ('perch_thread', ?, ?, 'origin')");
  sess.run("filer", "perch-live", "waiting-user", SIDS.unnamed, null, transcript(SIDS.unnamed, "Book the dolphin tour for Saturday"), SIDS.unnamed, projectId);
  sess.run("filer", "perch-live", "waiting-user", SIDS.named, "Plan the garden beds", transcript(SIDS.named, "SOMETHING THE TITLE MUST NEVER SEE"), SIDS.named, projectId);
  sess.run("filer", "perch-live", "waiting-user", SIDS.nofile, null, null, null, projectId);
  for (const sid of Object.values(SIDS)) file.run(sid, projectId);
  c.close();

  ({ loadProjectHome } = await import("../servers/gateway/dashboard/panels/project-home/data.js"));
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
});

after(() => {
  try { db.close(); } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true });
});

test("a waiting session with no label reads its transcript's first message", async () => {
  const project = { id: projectId, slug: "titles", name: "Titles", tasks_db_uri: null };
  const home = await loadProjectHome(db, project, { engine });
  const byHref = new Map(home.needsYou.map((r) => [r.href.split("#")[1], r]));
  assert.equal(byHref.get(SIDS.unnamed).title, "Book the dolphin tour for Saturday",
    "the lane's row reads the same title rule as a session card");
  assert.equal(byHref.get(SIDS.named).title, "Plan the garden beds", "a labeled session keeps its name");
  assert.equal(byHref.get(SIDS.nofile).title, null, "no transcript, no label: the row falls back to Untitled session");
});

test("the lane's rows render those titles on the home (and Untitled only when there is nothing)", async () => {
  const { projectHomeHtml } = await import("../servers/gateway/dashboard/panels/project-home/html.js");
  const project = { id: projectId, slug: "titles", name: "Titles", tasks_db_uri: null };
  const home = await loadProjectHome(db, project, { engine });
  const html = projectHomeHtml(home, project, "en");
  assert.match(html, /<span class="ph-row-title">Book the dolphin tour for Saturday<\/span>/);
  assert.match(html, /<span class="ph-row-title">Plan the garden beds<\/span>/);
  assert.match(html, new RegExp(`#${SIDS.nofile}"[^>]*><span class="ph-row-title">Untitled session<`));
  assert.doesNotMatch(html, /SOMETHING THE TITLE MUST NEVER SEE/);
});