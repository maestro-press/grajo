/**
 * Box files, phase 4: the THREE Box bells follow the owner's language.
 *
 * A notification row holds one string, so the language is picked AT CREATION from the owner's
 * language setting (`dashboard_settings.language`, the row every server-side bell reads) — never at
 * view time, and never from a second store. This file pins, for all three bells:
 *
 *   - the waiting-change bell (`BOX_PENDING_BELL`, servers/gateway/box-files/pending-store.js),
 *   - the needs-reconnect bell (`BOX_BELL_COPY.needs_reconnect`, servers/gateway/box-files/client.js),
 *   - the save-failed bell (`BOX_BELL_COPY.save_failed`, same file),
 *
 * that with the owner language `es` the row is written with the approved SPANISH title and body, and
 * with `en` — or with no setting at all — the approved ENGLISH ones. The group keys and the action
 * URLs are unchanged by the language. The words below are the approval, typed out here, so a
 * reworded i18n row fails.
 *
 * The bells are driven through their REAL default paths (no injected `notify`/`deliver`): a scratch
 * `crow.db` built by `scripts/init-db.js` and read back here, the way the other real-DB bell tests do.
 */
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "box-files-bells-"));
execFileSync(process.execPath, ["scripts/init-db.js"], { env: { ...process.env, CROW_DATA_DIR: dir }, stdio: "pipe" });
const dbPath = join(dir, "crow.db");
process.env.CROW_DB_PATH = dbPath;
delete process.env.CROW_DATA_DIR;

const { BOX_PENDING_BELL, BOX_PENDING_GROUP_KEY, BOX_PENDING_REVIEW_PATH, ringPendingBell } =
  await import("../servers/gateway/box-files/pending-store.js");
const { BOX_BELL_COPY, createBoxFilesClient } = await import("../servers/gateway/box-files/client.js");
const { writeBoxFilesSecrets, writeBoxFilesSecretsUnlocked } = await import("../servers/gateway/box-files/secrets.js");

/* --------------------------------------------------------- the approved copy */

const PENDING = Object.freeze({
  en: { title: "A Box change is waiting for you", body: "Crow will not save it to Box until you approve it." },
  es: { title: "Hay un cambio de Box esperándote", body: "Crow no lo guardará en Box hasta que lo apruebes." },
});

const NEEDS_RECONNECT = Object.freeze({
  en: {
    title: "Box needs to be reconnected",
    body: "Box needs to be reconnected. Crow could not renew its access.",
  },
  es: {
    title: "Hay que volver a conectar Box",
    body: "Hay que volver a conectar Box. Crow no pudo renovar su acceso.",
  },
});

const SAVE_FAILED = Object.freeze({
  en: {
    title: "Box access could not be saved",
    body: "Crow got new access from Box but could not save it. It will keep trying; until then, Box works only until Crow restarts.",
  },
  es: {
    title: "No se pudo guardar el acceso a Box",
    body: "Crow recibió un nuevo acceso de Box pero no pudo guardarlo. Seguirá intentándolo; mientras tanto, Box funciona solo hasta que Crow se reinicie.",
  },
});

/* ------------------------------------------------------------------ database */

function withDb(fn) {
  const db = new Database(dbPath);
  try { return fn(db); } finally { db.close(); }
}

/** The owner's language row: set it, or remove it (the "no setting" case). */
function setLanguage(value) {
  withDb((db) => {
    if (value === null) db.prepare("DELETE FROM dashboard_settings WHERE key = 'language'").run();
    else {
      db.prepare("INSERT INTO dashboard_settings (key, value) VALUES ('language', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(value);
    }
  });
}

/** Drop one group's open row, so each measurement is a fresh creation and not an in-place update. */
function clearBell(source) {
  withDb((db) => { db.prepare("DELETE FROM notifications WHERE source = ?").run(String(source)); });
}

function bellRow(source) {
  return withDb((db) => {
    const row = db.prepare("SELECT * FROM notifications WHERE source = ? ORDER BY id DESC").get(String(source));
    return row || null;
  });
}

const orNull = (row) => (row ? { title: row.title, body: row.body, action_url: row.action_url, source: row.source } : null);

/* --------------------------------------------------------------- the homes */

const root = join(dir, "homes");
let n = 0;
beforeEach(() => { n += 1; });

after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } });

/** A Crow home holding a Box credential whose access token is long expired. */
async function seedHome() {
  const home = join(root, `h${n}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(home, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, "secrets"), 0o700);
  await writeBoxFilesSecrets({
    crowHome: home,
    secrets: {
      clientId: "client-id-1",
      clientSecret: "client-secret-SECRET",
      accessToken: "access-token-OLD",
      refreshToken: "refresh-token-OLD",
      expiresAt: 1_000,
      account: { id: "42", name: "alex" },
    },
  });
  return home;
}

function tokenResponse() {
  return new Response(JSON.stringify({
    access_token: "access-token-NEW", expires_in: 3600, token_type: "bearer", refresh_token: "refresh-token-NEW",
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** A client with NO injected bell: its own default notice path writes the real row. */
function clientWith(home, fetchImpl, over = {}) {
  return createBoxFilesClient({
    crowHome: home,
    fetchImpl,
    now: () => 5_000_000,
    log: { warn: () => {}, error: () => {} },
    recordSecrets: () => {},
    recordDisplaySecrets: () => {},
    ...over,
  });
}

/* ------------------------------------------------------------ the bell shapes */

test("the group keys and action URLs are the ones the bells always carried", () => {
  assert.equal(BOX_PENDING_BELL.groupKey, BOX_PENDING_GROUP_KEY);
  assert.equal(BOX_PENDING_BELL.groupKey, "box-files:pending");
  assert.equal(BOX_PENDING_BELL.actionUrl, BOX_PENDING_REVIEW_PATH);
  assert.equal(BOX_PENDING_REVIEW_PATH, "/dashboard/box-files/pending");
  assert.equal(BOX_BELL_COPY.needs_reconnect.groupKey, "box-files:needs-reconnect");
  assert.equal(BOX_BELL_COPY.save_failed.groupKey, "box-files:save-failed");
});

/* ------------------------------------------------- the waiting-change bell */

for (const [label, value, copy] of [
  ["es", "es", PENDING.es],
  ["en", "en", PENDING.en],
  ["no setting", null, PENDING.en],
]) {
  test(`the waiting-change bell is created in ${label} with the approved words`, async () => {
    setLanguage(value);
    clearBell(BOX_PENDING_GROUP_KEY);
    assert.equal(await ringPendingBell({ deliver: async () => {}, log: { warn: () => {} }, record: { id: "a".repeat(32), op: "upload" } }), true);
    assert.deepEqual(orNull(bellRow(BOX_PENDING_GROUP_KEY)), {
      title: copy.title,
      body: copy.body,
      action_url: "/dashboard/box-files/pending",
      source: "box-files:pending",
    });
  });
}

/* ------------------------------------------------------- the client bells */

for (const [label, value, copy] of [
  ["es", "es", NEEDS_RECONNECT.es],
  ["en", "en", NEEDS_RECONNECT.en],
  ["no setting", null, NEEDS_RECONNECT.en],
]) {
  test(`the needs-reconnect bell is created in ${label} with the approved words`, async () => {
    setLanguage(value);
    clearBell(BOX_BELL_COPY.needs_reconnect.groupKey);
    const home = await seedHome();
    // "Sent but no answer": the grant may be spent, so the client latches and rings the owner.
    const client = clientWith(home, async () => { throw new TypeError("socket hang up"); });
    await assert.rejects(() => client.accessToken(), (err) => err.code === "needs_reconnect");
    assert.deepEqual(orNull(bellRow(BOX_BELL_COPY.needs_reconnect.groupKey)), {
      title: copy.title,
      body: copy.body,
      action_url: "/dashboard/box-files",
      source: "box-files:needs-reconnect",
    });
  });
}

for (const [label, value, copy] of [
  ["es", "es", SAVE_FAILED.es],
  ["en", "en", SAVE_FAILED.en],
  ["no setting", null, SAVE_FAILED.en],
]) {
  test(`the save-failed bell is created in ${label} with the approved words`, async () => {
    setLanguage(value);
    clearBell(BOX_BELL_COPY.save_failed.groupKey);
    const home = await seedHome();
    const client = clientWith(home, async () => tokenResponse(), {
      // Box rotated and the new pair could not be written: kept in memory, retried, and said ONCE.
      writeSecretsUnlocked: async () => { throw new Error("disk full"); },
    });
    assert.equal(await client.accessToken(), "access-token-NEW");
    assert.deepEqual(orNull(bellRow(BOX_BELL_COPY.save_failed.groupKey)), {
      title: copy.title,
      body: copy.body,
      action_url: "/dashboard/box-files",
      source: "box-files:save-failed",
    });
    // Nothing of the pair reached a row.
    assert.equal(JSON.stringify(bellRow(BOX_BELL_COPY.save_failed.groupKey)).includes("access-token"), false);
  });
}

/* ---------------------------------------------- the words are the i18n table */

test("the three bells read their words from the i18n keys (EN + ES)", async () => {
  const { translations } = await import("../servers/gateway/dashboard/shared/i18n.js");
  const rows = [
    ["boxFiles.bell.pendingTitle", PENDING, "title"],
    ["boxFiles.bell.pendingBody", PENDING, "body"],
    ["boxFiles.bell.needsReconnectTitle", NEEDS_RECONNECT, "title"],
    ["boxFiles.bell.needsReconnectBody", NEEDS_RECONNECT, "body"],
    ["boxFiles.bell.saveFailedTitle", SAVE_FAILED, "title"],
    ["boxFiles.bell.saveFailedBody", SAVE_FAILED, "body"],
  ];
  for (const [key, pair, field] of rows) {
    assert.ok(translations[key], `${key} exists`);
    for (const lang of ["en", "es"]) {
      assert.equal(translations[key][lang], pair[lang][field], `${key} ${lang} is the approved sentence, verbatim`);
    }
  }
});