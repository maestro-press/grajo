/**
 * The owner notice for a contained bot whose bash "auto" classifier could not be
 * put on a door (servers/shared/bot-classifier-bell.js).
 *
 * The spawn itself is unaffected — pi-lab fails closed as it does with no
 * classifier at all — but until this existed the only trace was one
 * console.error line nobody reads, so every command silently asked (Perch) or
 * was refused (channels). One bell per instance per 24 h, never one per spawn;
 * the words are the approved EN + ES pair, picked with the owner's dashboard
 * language (the same `dashboard_settings.language` every server-side bell reads).
 *
 * A failure to write it is swallowed and logged: this runs inside a spawn.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cls-bell-"));
process.env.CROW_DATA_DIR = dir;
delete process.env.CROW_DB_PATH;

let db, bell, translations, OWN_NOTIFIED_KEY;

before(async () => {
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe", cwd: new URL("..", import.meta.url).pathname,
  });
  const { createDbClient } = await import("../servers/db.js");
  db = createDbClient();
  bell = await import("../servers/shared/bot-classifier-bell.js");
  ({ translations } = await import("../servers/gateway/dashboard/shared/i18n.js"));
  OWN_NOTIFIED_KEY = bell.CLASSIFIER_UNREACHABLE_NOTIFIED_AT_KEY;
});
after(() => { try { db && db.close && db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const reset = async () => {
  await db.execute({ sql: "DELETE FROM notifications", args: [] });
  await db.execute({ sql: "DELETE FROM dashboard_settings WHERE key IN (?, 'language')", args: [OWN_NOTIFIED_KEY] });
};
const setLang = (lang) => db.execute({ sql: "INSERT OR REPLACE INTO dashboard_settings (key, value) VALUES ('language', ?)", args: [lang] });
/** A notify seam that records every bell and can be made to throw. */
const seam = (mode = "ok") => {
  const calls = [];
  const notify = async (_db, payload) => {
    if (mode === "throw") throw new Error("notification write failed");
    calls.push(payload);
    return { id: calls.length, delivery: payload };
  };
  return { calls, notify };
};
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const HOUR = 60 * 60 * 1000;

test("the approved wording is exactly what the i18n table carries (en + es)", () => {
  const { CLASSIFIER_UNREACHABLE_TITLE_KEY, CLASSIFIER_UNREACHABLE_BODY_KEY } = bell;
  assert.deepEqual(translations["botbuilder.classifierContainedUnreachable"], {
    en: "The safety check is set to {ref}, but bots that run contained can't reach that address: no model on the Models page is served there. Until it is, Auto asks about every command in Perch and refuses commands in channels. Add the model on the Models page, or pick another model for the safety check.",
    es: "La verificación de seguridad apunta a {ref}, pero los bots que se ejecutan aislados no pueden llegar a esa dirección: ningún modelo de la página Modelos se sirve allí. Hasta que lo haya, Automático pregunta por cada comando en Perch y rechaza los comandos en los canales. Añade el modelo en la página Modelos o elige otro modelo para la verificación de seguridad.",
  });
  assert.deepEqual(translations[CLASSIFIER_UNREACHABLE_TITLE_KEY], {
    en: "Bots ask about every command",
    es: "Los bots preguntan por cada comando",
  });
  assert.deepEqual(translations[CLASSIFIER_UNREACHABLE_BODY_KEY], {
    en: "The safety check can't be reached by contained bots, so Auto asks about every command in Perch and refuses commands in channels. Bot Builder shows how to fix it.",
    es: "Los bots aislados no pueden llegar a la verificación de seguridad, así que Automático pregunta por cada comando en Perch y rechaza los comandos en los canales. Bot Builder muestra cómo corregirlo.",
  });
});

test("an unreachable contained classifier rings ONE bell per instance per 24 h", async () => {
  await reset();
  const s = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0 }), "rang");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].title, translations[bell.CLASSIFIER_UNREACHABLE_TITLE_KEY].en);
  assert.equal(s.calls[0].body, translations[bell.CLASSIFIER_UNREACHABLE_BODY_KEY].en);
  assert.equal(s.calls[0].source, bell.CLASSIFIER_UNREACHABLE_SOURCE);
  // A second, third spawn inside the window: no second bell.
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0 + HOUR }), "already");
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0 + 23 * HOUR }), "already");
  assert.equal(s.calls.length, 1, "never one per spawn");
  // Past the window the condition is still true, so it rings again.
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0 + 25 * HOUR }), "rang");
  assert.equal(s.calls.length, 2);
});

test("the bell speaks the owner's dashboard language", async () => {
  await reset();
  await setLang("es");
  const s = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0 }), "rang");
  assert.equal(s.calls[0].title, translations[bell.CLASSIFIER_UNREACHABLE_TITLE_KEY].es);
  assert.equal(s.calls[0].body, translations[bell.CLASSIFIER_UNREACHABLE_BODY_KEY].es);
  // An unknown stored value falls back to English, as every other server bell does.
  await reset();
  await setLang("fr");
  const en = seam();
  await bell.notifyClassifierUnreachable({ db, notify: en.notify, nowMs: T0 });
  assert.equal(en.calls[0].title, translations[bell.CLASSIFIER_UNREACHABLE_TITLE_KEY].en);
});

test("a bell that cannot be written is swallowed and logged, and is offered again later", async () => {
  await reset();
  const logs = [];
  const s = seam("throw");
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: s.notify, nowMs: T0, log: (l) => logs.push(l) }), "failed");
  assert.equal(logs.length, 1, "the failure is logged, never thrown at the spawn");
  assert.equal(logs[0].includes("notification write failed"), true, logs[0]);
  // Nothing was stamped, so the next spawn offers it again instead of staying silent for a day.
  const ok = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: ok.notify, nowMs: T0 + HOUR }), "rang");
  assert.equal(ok.calls.length, 1);
});

test("no database handle is an ordinary no-op, not a failure", async () => {
  const s = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ notify: s.notify, nowMs: T0 }), "no-db");
  assert.equal(s.calls.length, 0);
  // An unreadable store (a closed or foreign connection) is swallowed the same way.
  const logs = [];
  const broken = { execute() { throw new Error("SQLITE_CANTOPEN"); } };
  assert.equal(await bell.notifyClassifierUnreachable({ db: broken, notify: s.notify, nowMs: T0, log: (l) => logs.push(l) }), "failed");
  assert.equal(logs.length, 1);
});

test("the default seam is createNotification (the bell every other server notice uses)", async () => {
  await reset();
  const row = await bell.notifyClassifierUnreachable({ db, nowMs: T0 });
  assert.equal(row, "rang");
  const { rows } = await db.execute({ sql: "SELECT title, body, source, type FROM notifications", args: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, bell.CLASSIFIER_UNREACHABLE_SOURCE);
  assert.equal(rows[0].title, translations[bell.CLASSIFIER_UNREACHABLE_TITLE_KEY].en);
  assert.equal(rows[0].body, translations[bell.CLASSIFIER_UNREACHABLE_BODY_KEY].en);
});

test("a stamp in the future, or one that is not a date, never silences the bell", async () => {
  const stamp = (value) => db.execute({
    sql: "INSERT OR REPLACE INTO dashboard_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))",
    args: [OWN_NOTIFIED_KEY, value],
  });
  const stampedAt = async () => {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [OWN_NOTIFIED_KEY] });
    return rows && rows[0] ? rows[0].value : null;
  };
  // A future-dated stamp — what a bot (or any writer of this bot-writable row) can leave
  // behind — used to block the bell for good: `now - last` is negative, so the cooldown
  // never expired. It is no evidence of a recent ring, so the bell rings and the stamp is
  // rewritten with the real time.
  await reset();
  await stamp("9999-01-01T00:00:00Z");
  const future = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: future.notify, nowMs: T0 }), "rang");
  assert.equal(future.calls.length, 1);
  assert.equal(await stampedAt(), new Date(T0).toISOString(), "the stamp is reset to the real time");
  // An unparseable stamp is treated the same way (missing, not "recent").
  await reset();
  await stamp("not-a-date");
  const garbage = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: garbage.notify, nowMs: T0 }), "rang");
  assert.equal(garbage.calls.length, 1);
  assert.equal(await stampedAt(), new Date(T0).toISOString());
  // Inside the window: a stamp one hour ago still holds the bell.
  await reset();
  await stamp(new Date(T0 - HOUR).toISOString());
  const recent = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: recent.notify, nowMs: T0 }), "already");
  assert.equal(recent.calls.length, 0);
  // Past the window: it rings again.
  await reset();
  await stamp(new Date(T0 - 25 * HOUR).toISOString());
  const old = seam();
  assert.equal(await bell.notifyClassifierUnreachable({ db, notify: old.notify, nowMs: T0 }), "rang");
  assert.equal(old.calls.length, 1);
});

test("the bridge wires the notice exactly where the drop is logged", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../scripts/pi-bots/bridge.mjs", import.meta.url), "utf8");
  assert.match(src, /onUnreachable: \(\) => \{[\s\S]{0,800}?notifyClassifierUnreachable\(/,
    "the spawn passes the notice seam into containedClassifierBlock");
  assert.match(src, /notifyClassifierUnreachable\(\{ db: betterSqliteDb\(conn\) \}\)/,
    "it writes through the instance's own crow.db, opened for the one call");
  assert.match(src, /const conn = db\(CROW_DB\);[\s\S]{0,400}?conn\.close\(\)/,
    "and closes that connection again: a spawn must not leak a sqlite handle per turn");
});