/**
 * The default job-failure notifier against a real scratch crow.db (init-db), read back
 * from the notifications table. Separate file: it needs its own CROW_DB_PATH and a
 * schema-complete database.
 */
import { test, after } from "node:test";
// S26: installs the job seal (servers/shared/bot-job-seam.js) in this process, as the bridge and the gateway do.
import "../servers/shared/bot-job-seal.js";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "botjob-bell-real-"));
execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe" });
const dbPath = join(dir, "crow.db");
process.env.CROW_DB_PATH = dbPath;
delete process.env.CROW_DATA_DIR;
after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });

const EN_BODY = "A scheduled job for this bot did not finish. It will run again at its next scheduled time.";
const ES_BODY = "Una tarea programada de este bot no terminó. Se ejecutará de nuevo en su próxima hora programada.";
const NOW = () => Date.parse("2026-11-25T10:00:00Z");

async function ringFor(botId) {
  const runner = await import("../scripts/pi-bots/job_runner.mjs");
  runner.enqueueJob({ bot_id: botId, goal: "g", source: "schedule" });
  const bridge = { loadBot: () => { throw new Error("contain refused: SECRET-ERROR-TEXT"); } };
  const r = await runner.runOnce({ bridge, now: NOW });
  assert.equal(r.status, "failed");
  const d = new Database(dbPath);
  try {
    const n = d.prepare("SELECT * FROM notifications WHERE source = 'pi-bots' AND title LIKE ?").get("%" + botId + "%");
    assert.ok(n, "a bell was written for " + botId);
    assert.equal(JSON.stringify(n).includes("SECRET"), false);
    assert.equal(JSON.stringify(n).includes("refused"), false);
    return n;
  } finally { d.close(); }
}

function setLanguage(value) {
  const d = new Database(dbPath);
  try {
    if (value === null) d.prepare("DELETE FROM dashboard_settings WHERE key='language'").run();
    else d.prepare("INSERT INTO dashboard_settings (key, value) VALUES ('language', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value);
  } finally { d.close(); }
}

test("language es: Spanish title and body, exact", async () => {
  setLanguage("es");
  const n = await ringFor("lang-es-bot");
  assert.equal(n.title, "El turno de lang-es-bot falló");
  assert.equal(n.body, ES_BODY);
});

test("an unrecognized language falls back to English, exact", async () => {
  setLanguage("fr");
  const n = await ringFor("lang-fr-bot");
  assert.equal(n.title, "lang-fr-bot's turn failed");
  assert.equal(n.body, EN_BODY);
});

test("an unreadable language setting falls back to English, exact", async () => {
  const d = new Database(dbPath);
  try { d.exec("ALTER TABLE dashboard_settings RENAME TO dashboard_settings_gone"); } finally { d.close(); }
  try {
    const n = await ringFor("lang-broken-bot");
    assert.equal(n.title, "lang-broken-bot's turn failed");
    assert.equal(n.body, EN_BODY);
  } finally {
    const d2 = new Database(dbPath);
    try { d2.exec("ALTER TABLE dashboard_settings_gone RENAME TO dashboard_settings"); } finally { d2.close(); }
  }
});

test("default notifier writes one fixed-text attention notification, no error text anywhere", async () => {
  const runner = await import("../scripts/pi-bots/job_runner.mjs");
  const job_id = runner.enqueueJob({ bot_id: "real-bot", goal: "g", source: "schedule" });
  const bridge = { loadBot: () => { throw new Error("contain refused: SECRET-ERROR-TEXT"); } };
  const r = await runner.runOnce({ bridge, now: () => Date.parse("2026-11-25T10:00:00Z") });
  assert.equal(r.status, "failed");
  const d = new Database(dbPath);
  try {
    const rows = d.prepare("SELECT * FROM notifications WHERE source = 'pi-bots' AND title LIKE '%real-bot%'").all();
    assert.equal(rows.length, 1);
    const n = rows[0];
    assert.equal(n.type, "attention");
    assert.equal(n.priority, "normal");
    assert.equal(n.title, "real-bot's turn failed");
    assert.equal(n.body, EN_BODY);
    assert.equal(n.action_url, "/dashboard/bot-builder?bot=real-bot");
    assert.deepEqual(JSON.parse(n.metadata), { bot_id: "real-bot", kind: "job-failed", job_id });
    assert.equal(JSON.stringify(n).includes("SECRET"), false);
    assert.equal(JSON.stringify(n).includes("refused"), false);
  } finally { d.close(); }
});
