// Shared harness for tests/settings-llm-profiles-{ai,vision,stt}.test.js: a private scratch crow.db per test
// (built by the in-repo init-db) and a fake res that records the JSON the section answers with.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function scratchDb(t) {
  const dir = mkdtempSync(join(tmpdir(), "llm-profiles-"));
  const path = join(dir, "crow.db");
  const r = spawnSync(process.execPath, ["scripts/init-db.js"], {
    cwd: ROOT, env: { ...process.env, CROW_HOME: dir, CROW_DB_PATH: path, CROW_DATA_DIR: dir }, encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`init-db failed: ${r.stderr}`);
  const { createDbClient } = await import("../../servers/db.js");
  const db = createDbClient(path);
  t.after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return db;
}

export function fakeRes() {
  const res = { body: null, json(b) { res.body = b; return res; }, redirectAfterPost() {}, status() { return res; } };
  return res;
}

export async function act(section, db, action, body) {
  const res = fakeRes();
  const handled = await section.handleAction({ req: { body: { action, ...body } }, res, db, action });
  return { handled, body: res.body };
}

export async function globalJson(db, key) {
  const r = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [key] });
  return r.rows[0]?.value ? JSON.parse(r.rows[0].value) : null;
}

export async function setGlobal(db, key, value) {
  await db.execute({
    sql: `INSERT INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [key, JSON.stringify(value)],
  });
}

// Every place a full key could leak in a render: the HTML itself (which also carries the inline JSON for the
// edit forms).
export function assertNoKey(assert, html, key, what) {
  assert.ok(!html.includes(key), `${what}: the full key appears in the rendered page`);
}
