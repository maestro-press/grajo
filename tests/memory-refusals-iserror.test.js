/**
 * Memory-server refusals carry `isError: true`, so a model never reads a refusal as done
 * (refusal audit, 2026-11-30): the writing-rules refusal from the three context-section tools,
 * the disabled-notification-type refusal (with its next step), the protected-key refusal on
 * crow_add_context_section, and the crow_update_schedule bot-routine and run-now refusals.
 * Real init-db into a tmpdir (never ~/.crow).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "memory-refusals-iserror-"));
process.env.CROW_DATA_DIR = dir;
process.env.CROW_HOME = join(dir, "home");
delete process.env.CROW_DB_PATH;
const DB_FILE = join(dir, "crow.db");
const REPO = new URL("..", import.meta.url).pathname;
const x = (sql, ...args) => { const c = new Database(DB_FILE); try { return c.prepare(sql).run(...args); } finally { c.close(); } };

let client;
before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: REPO });
  const { createMemoryServer } = await import("../servers/memory/server.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const server = createMemoryServer(DB_FILE);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(st), client.connect(ct)]);
});
after(async () => { try { await client?.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const call = async (name, args, meta) => {
  const r = await client.callTool(meta ? { name, arguments: args, _meta: meta } : { name, arguments: args });
  return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
};

const WRITING = "The writing rules can only be changed by the operator, from the dashboard (Skills, Writing rules).";
const peer = { "crow/actor": { kind: "peer" } };

test("(a) the writing-rules refusal is an error from all three context-section tools", async () => {
  const cases = [
    ["crow_update_context_section", { section_key: "writing_style", content: "x" }],
    ["crow_add_context_section", { section_key: "writing_style", section_title: "W", content: "x" }],
    ["crow_delete_context_section", { section_key: "writing_style" }],
  ];
  for (const [name, args] of cases) {
    const r = await call(name, args, peer);
    assert.equal(r.text, WRITING, name);
    assert.equal(r.isError, true, name);
  }
});

test("protected-key refusal on crow_add_context_section is an error", async () => {
  const r = await call("crow_add_context_section", { section_key: "identity", section_title: "I", content: "x" });
  assert.equal(r.text, 'Cannot create section with protected key "identity". Use crow_update_context_section to modify it.');
  assert.equal(r.isError, true);
});

test("(b) a disabled notification type is an error and names the next step", async () => {
  x("INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES ('notification_prefs', ?)", JSON.stringify({ types_enabled: ["media"] }));
  const r = await call("crow_create_notification", { title: "hi", type: "reminder" });
  assert.equal(r.text, 'Notification type "reminder" is disabled in user preferences. The owner can turn it on with crow_notification_settings (action set, types_enabled).');
  assert.equal(r.isError, true);
  x("DELETE FROM dashboard_settings WHERE key = 'notification_prefs'");
});

test("(c) crow_update_schedule refusals for bot routines and run-now are errors", async () => {
  const bot = Number(x("INSERT INTO schedules (task, cron_expression, enabled, next_run) VALUES ('pipeline:botcron:beta', '0 9 * * *', 1, '2030-01-01T15:00:00.000Z')").lastInsertRowid);
  const other = Number(x("INSERT INTO schedules (task, cron_expression, enabled, next_run) VALUES ('pipeline:other', '0 9 * * *', 1, '2030-01-01T15:00:00.000Z')").lastInsertRowid);

  const change = await call("crow_update_schedule", { id: bot, enabled: false }, peer);
  assert.equal(change.text, "Only the operator can change a bot routine (in Bot Builder).");
  assert.equal(change.isError, true);

  const runBot = await call("crow_update_schedule", { id: bot, run_now: true });
  assert.equal(runBot.text, "Bot routines are run from Bot Builder.");
  assert.equal(runBot.isError, true);

  const runOther = await call("crow_update_schedule", { id: other, run_now: true });
  assert.equal(runOther.text, "This schedule cannot be run by hand.");
  assert.equal(runOther.isError, true);

  const reminder = Number(x("INSERT INTO schedules (task, cron_expression, enabled, next_run) VALUES ('reminder:r', '0 9 * * *', 1, '2030-01-01T15:00:00.000Z')").lastInsertRowid);
  x("ALTER TABLE schedule_runs RENAME TO schedule_runs_hidden");
  try {
    const noHistory = await call("crow_update_schedule", { id: reminder, run_now: true });
    assert.equal(noHistory.text, "This Crow has not been updated for run history yet; restart its gateway and try again.");
    assert.equal(noHistory.isError, true);
  } finally {
    x("ALTER TABLE schedule_runs_hidden RENAME TO schedule_runs");
  }
});
