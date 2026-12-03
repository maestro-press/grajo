/**
 * The Bot Builder save confirmation's home-project line (`?pin=...`), which used to REFLECT its own
 * text into the page.
 *
 * The save handlers composed a sentence (the project, the uuid, a peer's name for it) and put it in
 * the redirect query; the panel rendered that string. A query string is attacker-controlled, so a
 * crafted link could paste any sentence into Crow's own status notice. The query now carries only an
 * ENUM (`pinned` | `pending`), and `pinNoticeHtml` composes the sentence from THIS instance's rows
 * (bot definition + project name), through the same i18n text the handlers use.
 *
 * Scratch crow.db only.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmScratch } from "./helpers/safe-rm.js";

const root = mkdtempSync(join(tmpdir(), "bot-builder-pin-notice-"));
process.env.CROW_HOME = join(root, "crow");
process.env.CROW_DATA_DIR = join(root, "data");
process.env.CROW_DB_PATH = join(root, "data", "crow.db");

const U_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
let db = null;
let pinNoticeHtml = null;
let t = null;
let fill = null;

before(async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(root, "data"), { recursive: true });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient(process.env.CROW_DB_PATH);
  await db.executeMultiple(`
    CREATE TABLE project_spaces (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL UNIQUE, slug TEXT, name TEXT, status TEXT DEFAULT 'active', archived_at TEXT);
    CREATE TABLE pi_bot_defs (bot_id TEXT PRIMARY KEY, display_name TEXT, definition TEXT NOT NULL, project_id INTEGER, enabled INTEGER DEFAULT 1);
  `);
  const created = await db.execute({
    sql: "INSERT INTO project_spaces (uuid, slug, name, status) VALUES (?,?,?,'active') RETURNING id",
    args: [U_A, "home-alpha", "Home Alpha"],
  });
  await db.execute({
    sql: "INSERT INTO pi_bot_defs (bot_id, display_name, definition, project_id, enabled) VALUES (?,?,?,?,1)",
    args: ["helper", "Helper", JSON.stringify({ home_project_uuid: U_A }), Number(created.rows[0].id)],
  });
  ({ pinNoticeHtml } = await import("../servers/gateway/dashboard/panels/bot-builder.js"));
  ({ t, fill } = await import("../servers/gateway/dashboard/shared/i18n.js"));
});

after(async () => {
  try { db?.close?.(); } catch { /* closed */ }
  rmScratch(root);
});

test("the notice is composed from the enum and this instance's rows", async () => {
  const html = await pinNoticeHtml({ pin: "pinned", bot: "helper" }, db, "en");
  assert.equal(html.includes(fill(t("botbuilder.homePinSaved", "en"), { project: "Home Alpha", uuid: U_A })), true, html);
  assert.match(html, /role="status"/);

  const pending = await pinNoticeHtml({ pin: "pending", bot: "helper" }, db, "en");
  assert.equal(pending.includes(fill(t("botbuilder.homePinPending", "en"), { project: "Home Alpha" })), true, pending);
  assert.notEqual(pending, html, "the two codes say different things");
});

test("a value that only LOOKS like a pin code is not rendered", async () => {
  const crafted = "<script>alert(1)</script> Home project pinned for you";
  const html = await pinNoticeHtml({ pin: crafted, bot: "helper" }, db, "en");
  assert.equal(html, "", "an unknown code renders no notice at all");
  const escapedAttempt = await pinNoticeHtml({ pin: "PINNED", bot: "helper" }, db, "en");
  assert.equal(escapedAttempt, "", "the code is matched exactly");

  // The saved-text path escapes what it does show (a project name is owner data, escaped normally).
  await db.execute({ sql: "UPDATE project_spaces SET name = ? WHERE uuid = ?", args: ["<b>Maple</b>", U_A] });
  const html2 = await pinNoticeHtml({ pin: "pinned", bot: "helper" }, db, "en");
  assert.equal(html2.includes("<b>"), false, "the project name is escaped");
  assert.equal(html2.includes("&lt;b&gt;"), true, html2);
});