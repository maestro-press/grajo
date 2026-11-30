// pm-workspace Monday sync: a board in mirror mode never writes to Monday. Mirror mode with a kanban
// target used to pass validation and then fall through to the two-way path, which creates Monday items
// for unmapped local cards and pushes local edits. Validation now refuses that pair, and the dispatch
// picks the path by mode, so a mirror board can only ever reach the pull-only mirror code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const REPO_ROOT = new URL("..", import.meta.url).pathname;

test("validation refuses mirror mode with a kanban target", async () => {
  const { validateSyncConfig } = await import("../bundles/pm-workspace/server/sync/mapping.js");
  assert.throws(
    () => validateSyncConfig({ boards: [{ board_id: "201", mode: "mirror", target: { kind: "kanban", project_id: 1 } }] }),
    /mirror/,
  );
  // control: the supported pairs still validate
  const ok = validateSyncConfig({ boards: [
    { board_id: "202", mode: "mirror", target: { kind: "tracker", slug: "team" } },
    { board_id: "203", mode: "twoway", target: { kind: "kanban", project_id: 1 } },
  ] });
  assert.equal(ok.boards.length, 2);
});

test("a mirror board on a kanban target sends no Monday mutation, even with an unmapped local card", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-monday-mirror-push-"));
  const original = globalThis.fetch;
  try {
    execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir, CROW_DB_PATH: "" }, stdio: "pipe", cwd: REPO_ROOT });
    const c = new Database(join(dir, "crow.db"));
    c.exec(`CREATE TABLE IF NOT EXISTS pm_sync_state (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT, board_id TEXT, item_id TEXT,
              local_kind TEXT, local_id INTEGER, content_hash TEXT, monday_updated_at TEXT, last_synced_at TEXT, UNIQUE(board_id, item_id));
            CREATE TABLE IF NOT EXISTS pm_sync_log (id INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT DEFAULT (datetime('now')),
              direction TEXT, board_id TEXT, action TEXT, item_ref TEXT, detail TEXT, ok INTEGER);`);
    const pid = Number(c.prepare("INSERT INTO project_spaces (slug, name, status) VALUES ('team', 'Team mirror', 'active')").run().lastInsertRowid);
    c.close();
    const t = new Database(join(dir, "tasks.db"));
    t.exec("CREATE TABLE tasks_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT, status TEXT, priority INTEGER, due_date TEXT, phase TEXT, owner TEXT, tags TEXT, project_id INTEGER, parent_id INTEGER, archived_at TEXT, updated_at TEXT, completed_at TEXT)");
    // a local card in the target project with no Monday mapping: the two-way path would create_item for it
    t.prepare("INSERT INTO tasks_items (title, status, project_id) VALUES ('local only card', 'pending', ?)").run(pid);
    t.close();

    const cfg = join(dir, "sync.json");
    writeFileSync(cfg, JSON.stringify({ boards: [
      { board_id: "301", mode: "mirror", target: { kind: "kanban", project_id: pid }, column_map: {} },
    ] }));

    const bodies = [];
    globalThis.fetch = async (_url, init) => {
      bodies.push(String(init?.body || ""));
      return new Response(JSON.stringify({ data: {
        boards: [{ items_page: { cursor: null, items: [] } }],
        create_item: { id: "9001" },
      } }), { status: 200, headers: { "Content-Type": "application/json" } });
    };

    const { createDbClient } = await import("../servers/db.js");
    const { runSync } = await import("../bundles/pm-workspace/server/sync/monday.js");
    const db = createDbClient(join(dir, "crow.db"));
    try {
      await runSync(db, { SYNC_CONFIG_FILE: cfg, MONDAY_TOKEN: "test-token", CROW_TASKS_DB_PATH: join(dir, "tasks.db") });
    } finally { db.close(); }
    const mutations = bodies.filter((b) => /mutation/.test(b));
    assert.deepEqual(mutations, [], "a mirror board must never send a Monday mutation");
  } finally {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
