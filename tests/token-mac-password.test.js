/**
 * P1b PR 3b of the keyed-token-hashes design: the dashboard password (`dashboard_settings.password_hash`)
 * becomes a keyed `p2$<salt>$<mac>` verifier, family `password`.
 *
 * A contained bot has read-write crow.db. As bare scrypt `salt:key` it could replace the row with
 * scrypt(its own password) and sign in as the owner. This file pins, against the real schema and the
 * real sign-in / step-up / settings / reset-password code:
 *   - the same password works before and after the conversion (no re-entry);
 *   - after it, a planted `salt:key` is refused and alarmed everywhere (sign-in, step-up, change
 *     password), and a `p2$` minted under ANOTHER key is refused;
 *   - a lost key is its own answer (not "Invalid password.", not counted toward the lockout), and
 *     `scripts/reset-password.js` refuses with its text and writes nothing;
 *   - the converter: happy path, no row, already keyed, junk, mirror-only adoption, pending-snapshot
 *     resume, second boot, in-process refusal on failure, the key-lost log line;
 *   - the writers (setPassword, reset-password) store `p2$` and the password still signs in;
 *   - `--reset` clears the row and leaves the box LOCKED, and `--rollback` restores the legacy value;
 *   - the dry run.
 *
 * Every run is in a scratch CROW_HOME; nothing here touches a real instance.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createDbClient } from "../servers/db.js";
import { writeSetting } from "../servers/gateway/dashboard/settings/registry.js";
import {
  PASSWORD_FAMILY, ensureKey, eraSettingKey, forgetTokenMacAlarms, forgetTokenMacKey, pepperFromLegacy, readState,
  tokenMacKeyPath,
} from "../servers/shared/token-mac.js";
import {
  PASSWORD_ROLLBACK_PREFIX, passwordKeyLostLogLine, runPasswordPepperBoot,
} from "../servers/gateway/boot/password-pepper.js";
import {
  KEY_LOST_LOGIN_ERROR, PasswordKeyUnavailableError, checkPassword, forgetForcedPasswordLegacyRefusal,
  isLegacyPasswordHash, isPepperedPasswordHash, mintPasswordHash,
} from "../servers/gateway/dashboard/password-pepper.js";
import { NO_PASSWORD_SET_ERROR, attemptLogin, isPasswordSet, setPassword } from "../servers/gateway/dashboard/auth.js";
import { createStepUpGate } from "../servers/gateway/dashboard/step-up.js";
import { writePasswordSetMarker } from "../servers/gateway/dashboard/password-set-marker.js";
import { t } from "../servers/gateway/dashboard/shared/i18n.js";
import {
  KEY_UNAVAILABLE_MESSAGE, makePasswordHash, writePasswordRecord,
} from "../scripts/reset-password.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "scripts", "token-hmac.mjs");
const RESET_PASSWORD = join(ROOT, "scripts", "reset-password.js");
const DRYRUN = join(ROOT, "scripts", "ops", "password-pepper-dryrun.mjs");
const INSTANCE_ID = "0123456789abcdef0123456789abcdef";
const PW = "correct horse battery staple";
const BOT_PW = "the bots own chosen password";
const NEW_PW = "a brand new password 2026";

const SAVED = {};
for (const k of ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"]) SAVED[k] = process.env[k];
const roots = [];
after(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  for (const root of roots) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

/** The previous release's stored form: scrypt `<salt>:<key>`. */
function legacyOf(password) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
}
/** The previous release's check, verbatim. */
function legacyAccepts(password, stored) {
  const [salt, hash] = stored.split(":");
  return scryptSync(password, salt, 64).toString("hex") === hash;
}

function forgetCaches() {
  forgetTokenMacKey();
  forgetTokenMacAlarms();
  forgetForcedPasswordLegacyRefusal();
}

// One initialised database, copied for every scratch instance.
const masterRoot = mkdtempSync(join(tmpdir(), "crow-password-pepper-master-"));
roots.push(masterRoot);
mkdirSync(join(masterRoot, "data"), { recursive: true });
execFileSync(process.execPath, ["scripts/init-db.js"], {
  env: { ...process.env, CROW_HOME: masterRoot, CROW_DATA_DIR: join(masterRoot, "data"), CROW_DB_PATH: join(masterRoot, "data", "crow.db") },
  cwd: ROOT, stdio: "pipe", timeout: 120_000,
});

/** A fresh scratch instance on the REAL schema, with every in-process cache forgotten. */
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "crow-password-pepper-"));
  roots.push(root);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "instance-id"), INSTANCE_ID, { mode: 0o600 });
  copyFileSync(join(masterRoot, "data", "crow.db"), join(dataDir, "crow.db"));
  process.env.CROW_HOME = root;
  process.env.CROW_DATA_DIR = dataDir;
  process.env.CROW_DB_PATH = join(dataDir, "crow.db");
  forgetCaches();
  const db = createDbClient(process.env.CROW_DB_PATH);
  return { root, db, dbPath: process.env.CROW_DB_PATH, secrets: join(root, "secrets"), close: () => { try { db.close(); } catch { /* closed */ } } };
}

const putRow = (db, value) => db.execute({
  sql: "INSERT INTO dashboard_settings (key, value, updated_at) VALUES ('password_hash', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  args: [value],
});
const rowOf = async (db) => (await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'password_hash'", args: [] })).rows[0]?.value ?? null;
const auditCount = async (db, family = PASSWORD_FAMILY) => (await db.execute({
  sql: "SELECT details FROM audit_log WHERE event_type = 'token_legacy_form'", args: [],
})).rows.filter((r) => { try { return JSON.parse(r.details).family === family; } catch { return false; } }).length;
const snapshots = (s) => (existsSync(s.secrets) ? readdirSync(s.secrets).filter((n) => n.startsWith(PASSWORD_ROLLBACK_PREFIX)) : []);
const loseKey = () => {
  renameSync(tokenMacKeyPath(), `${tokenMacKeyPath()}.moved`);
  forgetTokenMacKey();
};

function runCli(args, s) {
  forgetCaches();
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, CROW_HOME: s.root, CROW_DATA_DIR: join(s.root, "data"), CROW_DB_PATH: s.dbPath },
    cwd: ROOT, encoding: "utf8", timeout: 120_000,
  });
}

/** A converted box: a legacy password, the real boot, the key on disk. */
async function convertedBox(password = PW) {
  const s = scratch();
  const legacy = legacyOf(password);
  await putRow(s.db, legacy);
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.key, "ok");
  assert.equal(boot.converted, 1);
  return { s, legacy, keyed: await rowOf(s.db) };
}

// ─── the same password, before and after ────────────────────────────────────

test("the same password signs in before and after the conversion, with no re-entry", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);

  assert.equal((await checkPassword(PW, legacy, { db: s.db })).ok, true, "legacy accepted before the era");
  assert.ok((await attemptLogin(PW, "127.0.0.1")).token, "signs in on the legacy value");

  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.converted, 1);
  const keyed = await rowOf(s.db);
  assert.ok(isPepperedPasswordHash(keyed) && !isLegacyPasswordHash(keyed));
  assert.equal(keyed, pepperFromLegacy(legacy), "the keyed value is exactly the legacy hash keyed");

  assert.ok((await attemptLogin(PW, "127.0.0.1")).token, "the same password signs in after");
  assert.deepEqual((await checkPassword("not the password", keyed, { db: s.db })), { ok: false });
  assert.equal((await attemptLogin("not the password", "127.0.0.2")).error, "Invalid password.");
  s.close();
});

// ─── the headline forgery ───────────────────────────────────────────────────

test("after conversion a bot's own scrypt value is refused and alarmed in sign-in, step-up and change-password", async () => {
  const { s } = await convertedBox();
  const forged = legacyOf(BOT_PW);
  await putRow(s.db, forged);

  const login = await attemptLogin(BOT_PW, "127.0.0.1");
  assert.equal(login.error, "Invalid password.");
  assert.equal(login.token, undefined);
  assert.ok(await auditCount(s.db) >= 1, "token_legacy_form audited for the password family");
  const audits = JSON.stringify((await s.db.execute({ sql: "SELECT details FROM audit_log WHERE event_type = 'token_legacy_form'", args: [] })).rows);
  assert.ok(!audits.includes(forged.slice(0, 32)) && !audits.includes(forged.slice(33, 80)), "no value in the audit row");

  const gate = createStepUpGate();
  assert.equal((await gate.verify("session-a", { password: BOT_PW, grant: false })).ok, false, "step-up refuses it");

  const { default: section } = await import("../servers/gateway/dashboard/settings/sections/password.js");
  const redirects = [];
  const res = { redirectAfterPost: (url) => redirects.push(url) };
  await section.handleAction({
    req: { body: { current_password: BOT_PW, password: NEW_PW, confirm: NEW_PW } }, res, db: s.db, action: "change_password",
  });
  assert.ok(redirects[0].includes("error=wrong_current"), "change-password refuses it");
  assert.equal(await rowOf(s.db), forged, "nothing was written");
  s.close();
});

test("a p2$ minted under ANOTHER key is refused (a wrong password, not a lost key)", async () => {
  const a = await convertedBox();
  const foreign = a.keyed;
  a.s.close();
  const b = await convertedBox("some other password entirely");
  const verdict = await checkPassword(PW, foreign, { db: b.s.db });
  assert.deepEqual(verdict, { ok: false });
  await putRow(b.s.db, foreign);
  assert.equal((await attemptLogin(PW, "127.0.0.1")).error, "Invalid password.");
  b.s.close();
});

// ─── the key is lost ────────────────────────────────────────────────────────

test("a lost key after conversion is its own answer: the sign-in page text, not 'Invalid password.', and no lockout count", async () => {
  const { s } = await convertedBox();
  loseKey();

  const verdict = await checkPassword(PW, await rowOf(s.db), { db: s.db });
  assert.deepEqual(verdict, { ok: false, keyUnavailable: true });

  for (let i = 0; i < 8; i += 1) {
    const r = await attemptLogin("whatever-password-here", "10.9.9.9");
    assert.deepEqual(r, { error: KEY_LOST_LOGIN_ERROR, keyUnavailable: true }, "never locked, never 'Invalid password.'");
  }
  const lock = await s.db.execute({ sql: "SELECT 1 FROM audit_log WHERE event_type IN ('auth_login_failure', 'security_lockout_report')", args: [] });
  assert.equal(lock.rows.length, 0, "no failed-login row, no lockout");

  // The sign-in route's text (en and es), with the two recovery commands in the page source.
  assert.match(t("login.keyUnavailable", "en"), /^Crow can't check your password right now because its security key is missing or unreadable\. On this computer, stop Crow, run these two commands, then start Crow again and sign in:$/);
  assert.equal(t("login.keyUnavailable", "es"), "Crow no puede comprobar tu contraseña en este momento porque falta su clave de seguridad o no se puede leer. En este equipo, detén Crow, ejecuta estos dos comandos y luego vuelve a iniciar Crow e inicia sesión:");
  const route = readFileSync(join(ROOT, "servers/gateway/dashboard/index.js"), "utf8");
  assert.ok(route.includes('t("login.keyUnavailable", lang)') && route.includes("node scripts/token-hmac.mjs --reset\\nnpm run reset-password"));
  s.close();
});

test("the real sign-in page shows the key-unavailable text, not 'Invalid password.'", { timeout: 30_000 }, async () => {
  const { default: express } = await import("express");
  const { default: dashboardRouter } = await import("../servers/gateway/dashboard/index.js");
  const { createServer } = await import("node:http");
  const { s } = await convertedBox();
  loseKey();
  const app = express();
  app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
  app.use(dashboardRouter((req, res, next) => next()));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = server.address().port;
    const r = await fetch(`http://127.0.0.1:${port}/dashboard/login`, {
      signal: AbortSignal.timeout(10_000),
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: PW }),
    });
    const html = await r.text();
    assert.ok(html.includes("security key is missing or unreadable"), html.slice(0, 300));
    assert.ok(html.includes("node scripts/token-hmac.mjs --reset") && html.includes("npm run reset-password"));
    assert.ok(!html.includes("Invalid password."));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    s.close();
  }
});

test("reset-password.js refuses with its text and writes nothing when the key is lost", async () => {
  const { s, keyed } = await convertedBox();
  loseKey();
  const out = spawnSync(process.execPath, [RESET_PASSWORD], {
    env: { ...process.env, CROW_HOME: s.root, CROW_DATA_DIR: join(s.root, "data"), CROW_DB_PATH: s.dbPath },
    cwd: ROOT, encoding: "utf8", input: `${NEW_PW}\n${NEW_PW}\n`, timeout: 60_000,
  });
  assert.notEqual(out.status, 0);
  assert.ok(out.stderr.includes(KEY_UNAVAILABLE_MESSAGE), out.stderr);
  assert.equal(KEY_UNAVAILABLE_MESSAGE, "The security key is missing or unreadable, so a new password can't be saved yet. Stop Crow, run `node scripts/token-hmac.mjs --reset` first, then run this command again and start Crow.");
  assert.equal(await rowOf(s.db), keyed, "nothing was written");
  assert.ok(!existsSync(tokenMacKeyPath()), "and no key was created over the lost one");
  await assert.rejects(makePasswordHash(s.dbPath, NEW_PW), PasswordKeyUnavailableError);
  s.close();
});

// ─── the converter ──────────────────────────────────────────────────────────

test("converter happy path: snapshot (0600), CAS, state + mirror, the log line names the file but no value", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  const logs = [];
  const orig = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };
  let boot;
  try { boot = await runPasswordPepperBoot({ db: s.db }); } finally { console.log = orig; }
  assert.equal(boot.converted, 1);
  assert.equal(boot.family.form, "legacy");
  const [name] = snapshots(s);
  assert.ok(name, "a snapshot was written");
  assert.equal(statSync(join(s.secrets, name)).mode & 0o777, 0o600);
  const body = JSON.parse(readFileSync(join(s.secrets, name), "utf8"));
  assert.equal(body.family, PASSWORD_FAMILY);
  assert.deepEqual(body.rows, [{ legacy }]);
  assert.equal(readState().families[PASSWORD_FAMILY].rollback_file, name);
  assert.equal(readState().families[PASSWORD_FAMILY].count, 1);
  const mirror = (await s.db.execute({ sql: "SELECT value FROM dashboard_settings_overrides WHERE key = ?", args: [eraSettingKey(PASSWORD_FAMILY)] })).rows[0]?.value;
  assert.ok(mirror, "the DB mirror was written");
  assert.ok(logs.some((l) => l.includes(name)) && !logs.join("\n").includes(legacy.slice(0, 40)));
  // A second boot is a no-op scan.
  const again = await runPasswordPepperBoot({ db: s.db });
  assert.equal(again.converted, 0);
  assert.equal(again.family.scan, true);
  assert.equal(again.alarms, 0);
  assert.equal(snapshots(s).length, 1);
  s.close();
});

test("converter: no row marks the family converted with 0 (no snapshot)", async () => {
  const s = scratch();
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.converted, 0);
  assert.equal(boot.family.form, "none");
  assert.equal(readState().families[PASSWORD_FAMILY].count, 0);
  assert.equal(snapshots(s).length, 0);
  s.close();
});

test("converter: an already-keyed value is left alone and the family is marked", async () => {
  const { s, keyed } = await convertedBox();
  // Wipe the era to model "p2$ present, family not yet marked" (a restore of the state file only).
  rmSync(join(s.secrets, "token-hmac-state.json"), { force: true });
  for (const name of snapshots(s)) rmSync(join(s.secrets, name));
  await s.db.execute({ sql: "DELETE FROM dashboard_settings_overrides WHERE key = ?", args: [eraSettingKey(PASSWORD_FAMILY)] });
  forgetCaches();
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.family?.form ?? "p2", "p2");
  assert.equal(boot.converted, 0);
  assert.equal(await rowOf(s.db), keyed);
  s.close();
});

test("converter: a junk value is refused and alarmed, never aborts, and the family is still marked", async () => {
  const s = scratch();
  await putRow(s.db, "not-a-hash");
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.family.form, "junk");
  assert.equal(boot.alarms, 1);
  assert.equal(await rowOf(s.db), "not-a-hash", "left as it was");
  assert.ok(readState().families[PASSWORD_FAMILY].converted_at);
  assert.ok(await auditCount(s.db) >= 1);
  assert.equal((await attemptLogin("not-a-hash", "127.0.0.1")).error, "Invalid password.");
  s.close();
});

test("converter: an era recorded only in the database is adopted, never converted", async () => {
  const s = scratch();
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  await writeSetting(s.db, eraSettingKey(PASSWORD_FAMILY), new Date().toISOString(), { scope: "local" });
  assert.equal(readState().families[PASSWORD_FAMILY], undefined);
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.converted, 0);
  assert.ok(readState().families[PASSWORD_FAMILY].converted_at, "the state file adopted the era");
  assert.equal(await rowOf(s.db), legacy, "the legacy value was not converted");
  assert.ok(boot.alarms >= 1);
  assert.equal((await checkPassword(PW, legacy, { db: s.db })).legacyRefused, true);
  s.close();
});

test("converter: a pending snapshot resumes (its value only); another old-style value is alarmed, not laundered", async () => {
  // (a) the row still holds the snapshot value: it converts from the SNAPSHOT.
  const s = scratch();
  const key = ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const legacy = legacyOf(PW);
  mkdirSync(s.secrets, { recursive: true, mode: 0o700 });
  const name = `${PASSWORD_ROLLBACK_PREFIX}2026-01-01T00-00-00-000Z.json`;
  writeFileSync(join(s.secrets, name), JSON.stringify({ v: 1, family: PASSWORD_FAMILY, key_id: key.id, created_at: "x", rows: [{ legacy }] }), { mode: 0o600 });
  await putRow(s.db, legacy);
  const boot = await runPasswordPepperBoot({ db: s.db });
  assert.equal(boot.converted, 1);
  assert.equal(boot.family.rollbackFile, name);
  assert.equal(snapshots(s).length, 1, "no second snapshot");
  assert.ok(isPepperedPasswordHash(await rowOf(s.db)));
  s.close();

  // (b) the row holds something ELSE (written after the crash): not converted, alarmed.
  const u = scratch();
  const key2 = ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  mkdirSync(u.secrets, { recursive: true, mode: 0o700 });
  writeFileSync(join(u.secrets, name), JSON.stringify({ v: 1, family: PASSWORD_FAMILY, key_id: key2.id, created_at: "x", rows: [{ legacy: legacyOf(PW) }] }), { mode: 0o600 });
  const planted = legacyOf(BOT_PW);
  await putRow(u.db, planted);
  const boot2 = await runPasswordPepperBoot({ db: u.db });
  assert.equal(boot2.converted, 0);
  assert.equal(boot2.alarms, 1);
  assert.equal(await rowOf(u.db), planted);
  assert.ok(readState().families[PASSWORD_FAMILY].converted_at);
  u.close();
});

test("converter failure refuses legacy in this process, records no era, and the next boot resumes", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  const errors = [];
  const orig = console.error;
  console.error = (...a) => { errors.push(a.join(" ")); };
  let boot;
  try {
    boot = await runPasswordPepperBoot({ db: s.db, runTransaction: async () => { throw new Error("boom"); }, backoffMs: [0, 0, 0] });
  } finally { console.error = orig; }
  assert.equal(boot.family.state, "failed");
  assert.ok(errors.some((l) => l.includes("password conversion failed") && l.includes("Restarting the gateway retries the conversion")));
  assert.equal(readState().families[PASSWORD_FAMILY], undefined, "no era recorded");
  assert.equal((await checkPassword(PW, legacy, { db: s.db })).forced, true, "refused in this process (forced, not a forgery)");
  assert.equal((await attemptLogin(PW, "127.0.0.1")).error, "Invalid password.");

  forgetForcedPasswordLegacyRefusal();
  assert.equal((await checkPassword(PW, legacy, { db: s.db })).ok, true, "a new process accepts it again");
  const next = await runPasswordPepperBoot({ db: s.db });
  assert.equal(next.converted, 1, "the next boot resumes from the snapshot");
  assert.equal(snapshots(s).length, 1);
  s.close();
});

test("converter: a key lost at boot logs the one line (text 3) and carries on", async () => {
  const { s } = await convertedBox();
  loseKey();
  const errors = [];
  const orig = console.error;
  console.error = (...a) => { errors.push(a.join(" ")); };
  let boot;
  try { boot = await runPasswordPepperBoot({ db: s.db }); } finally { console.error = orig; }
  assert.equal(boot.key, "lost");
  const line = passwordKeyLostLogLine(tokenMacKeyPath());
  assert.deepEqual(errors, [line]);
  assert.equal(line, `[token-hmac] the dashboard password cannot be checked: the key at ${tokenMacKeyPath()} is missing or unreadable. Stop the gateway, run node scripts/token-hmac.mjs --reset, then npm run reset-password, then start the gateway.`);
  s.close();
});

// ─── round 2 ────────────────────────────────────────────────────────────────

/** A box with no password and a LOST key (a state file records an era, the key file is gone). */
async function lostKeyNoPasswordBox() {
  const s = scratch();
  await runPasswordPepperBoot({ db: s.db }); // no row: marks converted, creates the key + state
  loseKey();
  return s;
}

async function withLoginApp(fn) {
  const { default: express } = await import("express");
  const { default: dashboardRouter } = await import("../servers/gateway/dashboard/index.js");
  const { createServer } = await import("node:http");
  const app = express();
  app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
  app.use(dashboardRouter((req, res, next) => next()));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { return await fn(server.address().port); } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("MEDIUM 1: first-run with no usable key renders the key-unavailable page (200), never an unhandled throw", { timeout: 30_000 }, async () => {
  const s = await lostKeyNoPasswordBox();
  const { getSetupToken } = await import("../servers/gateway/dashboard/setup-token.js");
  const crashes = [];
  const onRejection = (e) => crashes.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    await withLoginApp(async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/dashboard/login`, {
        signal: AbortSignal.timeout(10_000),
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: PW, confirm: PW, setup_token: getSetupToken().token }),
      });
      const html = await r.text();
      assert.equal(r.status, 200, html.slice(0, 200));
      assert.ok(html.includes("stop Crow, run these two commands"), html.slice(0, 300));
      assert.ok(html.includes("node scripts/token-hmac.mjs --reset") && html.includes("npm run reset-password"));
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(crashes, []);
    assert.equal(await rowOf(s.db), null, "nothing was written");
  } finally {
    process.off("unhandledRejection", onRejection);
    s.close();
  }
});

test("MEDIUM 1: the hosted reset-complete route with no usable key renders the same page", { timeout: 30_000 }, async () => {
  const s = await lostKeyNoPasswordBox();
  const SAVED_ENV = { h: process.env.CROW_HOSTED, u: process.env.CROW_HOSTING_API_URL };
  const realFetch = globalThis.fetch;
  process.env.CROW_HOSTED = "1";
  process.env.CROW_HOSTING_API_URL = "http://hosting.example.invalid";
  globalThis.fetch = (url, ...rest) => (String(url).startsWith("http://hosting.example.invalid")
    ? Promise.resolve({ ok: true, json: async () => ({}) })
    : realFetch(url, ...rest));
  try {
    await withLoginApp(async (port) => {
      const r = await realFetch(`http://127.0.0.1:${port}/dashboard/reset/complete`, {
        signal: AbortSignal.timeout(10_000),
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "t", password: PW, confirm: PW }),
      });
      const html = await r.text();
      assert.equal(r.status, 200, html.slice(0, 200));
      assert.ok(html.includes("stop Crow, run these two commands"), html.slice(0, 300));
    });
    assert.equal(await rowOf(s.db), null);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of [["CROW_HOSTED", SAVED_ENV.h], ["CROW_HOSTING_API_URL", SAVED_ENV.u]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    s.close();
  }
});

test("MEDIUM 2: a transient failure on the first attempt is retried and the owner's password keeps working", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  let calls = 0;
  const flaky = (runner) => {
    calls += 1;
    if (calls === 1) throw new Error("SQLITE_BUSY: database is locked");
    return s.db.runTransaction(runner);
  };
  const boot = await runPasswordPepperBoot({ db: s.db, runTransaction: flaky, backoffMs: [1, 1, 1] });
  assert.equal(calls, 2);
  assert.equal(boot.family.state, "converted");
  assert.equal(boot.converted, 1);
  assert.ok(isPepperedPasswordHash(await rowOf(s.db)));
  assert.ok((await attemptLogin(PW, "127.0.0.1")).token, "the password works, nothing was refused");
  s.close();
});

test("LOW 3: a lost key with the family unconverted refuses legacy with keyUnavailable; a fresh box with no key still accepts it", async () => {
  // Fresh box: no key, no state. Legacy is accepted before the first boot.
  const fresh = scratch();
  const legacy = legacyOf(PW);
  await putRow(fresh.db, legacy);
  assert.equal((await checkPassword(PW, legacy, { db: fresh.db })).ok, true);
  assert.ok((await attemptLogin(PW, "127.0.0.1")).token);
  fresh.close();

  // Lost key: the state records an era, the password family is not converted, a bot planted a value.
  const s = scratch();
  ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  const { markConverted } = await import("../servers/shared/token-mac.js");
  await markConverted("report:link", { count: 0, rollbackFile: null, at: new Date().toISOString() });
  loseKey();
  const planted = legacyOf(BOT_PW);
  await putRow(s.db, planted);
  assert.deepEqual(await checkPassword(BOT_PW, planted, { db: s.db }), { ok: false, keyUnavailable: true });
  assert.deepEqual(await attemptLogin(BOT_PW, "127.0.0.1"), { error: KEY_LOST_LOGIN_ERROR, keyUnavailable: true });

  // The boot's key-lost return refuses legacy for the process too (and still reports the key problem).
  const orig = console.error;
  console.error = () => {};
  try { await runPasswordPepperBoot({ db: s.db }); } finally { console.error = orig; }
  assert.equal((await checkPassword(BOT_PW, planted, { db: s.db })).ok, false);
  s.close();
});

test("LOW 3: a snapshot that cannot be written ('skipped') refuses legacy in this process", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  const orig = console.warn;
  console.warn = () => {};
  let boot;
  try {
    boot = await runPasswordPepperBoot({
      db: s.db, backoffMs: [0], writeSnapshot: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    });
  } finally { console.warn = orig; }
  assert.equal(boot.family.state, "skipped");
  assert.equal((await checkPassword(PW, legacy, { db: s.db })).forced, true);
  s.close();
});

test("LOW 4: --rollback that drops the row with no marker leaves the box LOCKED, not first-run", async () => {
  const { s } = await convertedBox();
  assert.equal(existsSync(join(s.secrets, "dashboard-password-set")), false, "no marker to begin with");
  await setPassword(NEW_PW); // a p2$ the snapshot cannot prove (setPassword also writes a marker: remove it)
  rmSync(join(s.secrets, "dashboard-password-set"), { force: true });
  const out = runCli(["--rollback", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(await rowOf(s.db), null);
  assert.equal(existsSync(join(s.secrets, "dashboard-password-set")), true, "the marker was written first");
  assert.equal(await isPasswordSet(), true, "locked, never first-run");
  s.close();
});

test("LOW 5: --reset's closing lines say the password was cleared and name every family group", async () => {
  const { s } = await convertedBox();
  const out = runCli(["--reset", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(!out.stdout.includes("sign in again with the dashboard password"));
  assert.ok(out.stdout.includes("dashboard password cleared — set it again with: npm run reset-password"));
  assert.ok(/the report links and the dashboard password/.test(out.stdout), out.stdout);
  s.close();
});

test("NIT 8: step-up's legacy alarm audit row is written (awaited before the helper's own client closes)", async () => {
  const { s } = await convertedBox();
  await putRow(s.db, legacyOf(BOT_PW));
  const gate = createStepUpGate();
  assert.equal((await gate.verify("session-z", { password: BOT_PW, grant: false })).ok, false);
  assert.ok(await auditCount(s.db) >= 1, "the audit row landed");
  s.close();
});

// ─── round 3 ────────────────────────────────────────────────────────────────

test("LOW A: a forced refusal does not count toward the lockout, writes no token_legacy_form row, and logs one line", async () => {
  const s = scratch();
  const legacy = legacyOf(PW);
  await putRow(s.db, legacy);
  const orig = console.error;
  console.error = () => {};
  try {
    await runPasswordPepperBoot({ db: s.db, runTransaction: async () => { throw new Error("boom"); }, backoffMs: [0, 0, 0] });
  } finally { console.error = orig; }
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => { warns.push(a.join(" ")); };
  try {
    for (let i = 0; i < 8; i += 1) {
      const r = await attemptLogin(PW, "10.7.7.7");
      assert.deepEqual(r, { error: "Invalid password.", forced: true }, "never locked, still reads Invalid password.");
    }
  } finally { console.warn = origWarn; }
  assert.equal(await auditCount(s.db), 0, "no token_legacy_form row blames a bot");
  const rows = await s.db.execute({ sql: "SELECT 1 FROM audit_log WHERE event_type IN ('auth_login_failure', 'security_lockout_report')", args: [] });
  assert.equal(rows.rows.length, 0, "no failed-login row, no lockout");
  assert.deepEqual(warns.filter((l) => l.includes("did not finish")), ["[token-hmac] password conversion did not finish this boot; restart the gateway to retry"]);
  s.close();
});

test("LOW A: a genuinely converted era still alarms and counts toward the lockout", async () => {
  const { s } = await convertedBox();
  await putRow(s.db, legacyOf(BOT_PW));
  const r = await attemptLogin(BOT_PW, "10.8.8.8");
  assert.equal(r.error, "Invalid password.");
  assert.equal(r.forced, undefined);
  assert.ok(await auditCount(s.db) >= 1, "alarmed");
  const fails = await s.db.execute({ sql: "SELECT 1 FROM audit_log WHERE event_type = 'auth_login_failure'", args: [] });
  assert.equal(fails.rows.length, 1, "counted as a failed login");
  s.close();
});

test("LOW B: the retry window is capped (a seam clock), and never sleeps long", async () => {
  const s = scratch();
  await putRow(s.db, legacyOf(PW));
  let calls = 0;
  let t = 0;
  const orig = console.error;
  console.error = () => {};
  let boot;
  const began = Date.now();
  try {
    boot = await runPasswordPepperBoot({
      db: s.db, backoffMs: [1, 1, 1], capMs: 45_000, clock: () => { t += 60_000; return t; },
      runTransaction: async () => { calls += 1; throw new Error("SQLITE_BUSY"); },
    });
  } finally { console.error = orig; }
  assert.equal(boot.family.state, "failed");
  assert.equal(calls, 1, "the first failure already left the window over the cap: no further attempt");
  assert.ok(Date.now() - began < 2000);
  s.close();
});

// ─── the writers ────────────────────────────────────────────────────────────

test("setPassword and reset-password.js store p2$ and the password signs in; a lost key throws and writes nothing", async () => {
  const s = scratch();
  await setPassword(PW); // first run: a fresh box creates its key
  const first = await rowOf(s.db);
  assert.ok(isPepperedPasswordHash(first));
  assert.ok((await attemptLogin(PW, "127.0.0.1")).token);

  const hash = await makePasswordHash(s.dbPath, NEW_PW);
  assert.ok(isPepperedPasswordHash(hash));
  await writePasswordRecord(s.dbPath, hash);
  assert.equal(await rowOf(s.db), hash);
  assert.ok((await attemptLogin(NEW_PW, "127.0.0.1")).token);
  assert.equal((await attemptLogin(PW, "127.0.0.3")).error, "Invalid password.");

  loseKey();
  await assert.rejects(setPassword("yet another password 9"), PasswordKeyUnavailableError);
  assert.equal(await rowOf(s.db), hash, "nothing written");
  await assert.rejects(mintPasswordHash("x".repeat(14), { db: s.db }), PasswordKeyUnavailableError);
  s.close();
});

// ─── --reset ────────────────────────────────────────────────────────────────

test("--reset deletes the password row; the marker keeps the box LOCKED, and reset-password then works", async () => {
  const { s } = await convertedBox();
  writePasswordSetMarker({ crowHome: s.root });
  const out = runCli(["--reset", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes("dashboard password cleared — set it again with: npm run reset-password"), out.stdout);
  forgetCaches();
  assert.equal(await rowOf(s.db), null, "the row is gone");
  assert.equal(await isPasswordSet(), true, "the marker keeps it locked, never first-run");
  assert.equal((await attemptLogin(PW, "127.0.0.1")).error, NO_PASSWORD_SET_ERROR);
  assert.ok(readState().families[PASSWORD_FAMILY].converted_at);

  const hash = await makePasswordHash(s.dbPath, NEW_PW);
  await writePasswordRecord(s.dbPath, hash);
  assert.ok((await attemptLogin(NEW_PW, "127.0.0.1")).token);
  s.close();
});

// ─── --rollback ─────────────────────────────────────────────────────────────

test("--rollback restores the legacy value: the previous release's scrypt check passes for the same password", async () => {
  const { s, legacy } = await convertedBox();
  const out = runCli(["--rollback", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(await rowOf(s.db), legacy);
  assert.equal(legacyAccepts(PW, await rowOf(s.db)), true);
  assert.ok(/password\s+1 restored/.test(out.stdout), out.stdout);
  s.close();
});

test("--rollback: a password set after the conversion is deleted (LOCKED) and the output says so", async () => {
  const { s } = await convertedBox();
  writePasswordSetMarker({ crowHome: s.root });
  await setPassword(NEW_PW);
  assert.ok(isPepperedPasswordHash(await rowOf(s.db)));
  const out = runCli(["--rollback", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(await rowOf(s.db), null);
  assert.equal(await isPasswordSet(), true, "still locked, not first-run");
  assert.ok(out.stdout.includes("LOCKED") && out.stdout.includes("npm run reset-password"), out.stdout);
  s.close();
});

test("--rollback: a bare salt:key this run did not restore is removed", async () => {
  const { s } = await convertedBox();
  await putRow(s.db, legacyOf(BOT_PW));
  const out = runCli(["--rollback", "--yes", "--force-while-running"], s);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(await rowOf(s.db), null);
  assert.ok(/1 removed/.test(out.stdout), out.stdout);
  s.close();
});

test("--rollback interrupted after the commit: the re-run spares exactly the value the first run restored", async () => {
  const { s, legacy } = await convertedBox();
  forgetCaches();
  const first = spawnSync(process.execPath, [CLI, "--rollback", "--yes", "--force-while-running"], {
    env: {
      ...process.env, CROW_HOME: s.root, CROW_DATA_DIR: join(s.root, "data"), CROW_DB_PATH: s.dbPath,
      CROW_TEST_ONLY_TOKEN_HMAC_ROLLBACK_INTERRUPT: "commit",
    },
    cwd: ROOT, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(first.status, 7, first.stderr);
  assert.equal(await rowOf(s.db), legacy);
  const again = runCli(["--rollback", "--yes", "--force-while-running"], s);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(await rowOf(s.db), legacy, "the restored value was spared, not swept");
  s.close();
});

// ─── the dry run ────────────────────────────────────────────────────────────

test("the dry run: PASS on a legacy password and on no password, STOP on junk; prints forms and counts only", async () => {
  const run = async (value) => {
    const s = scratch();
    if (value !== null) await putRow(s.db, value);
    await s.db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    s.close();
    const copy = join(s.root, "copy.db");
    copyFileSync(s.dbPath, copy);
    writeFileSync(join(s.root, "instance-id"), INSTANCE_ID);
    const out = spawnSync(process.execPath, [DRYRUN, "--db", `box=${copy}`, "--files-from", s.root], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env } });
    return out;
  };
  const legacy = legacyOf(PW);
  const ok = await run(legacy);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(ok.stdout.includes("password row present: yes; form before: legacy; form after: p2$"), ok.stdout);
  assert.ok(ok.stdout.includes("PASS"));
  assert.ok(!ok.stdout.includes(legacy.slice(0, 20)));
  const none = await run(null);
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.ok(none.stdout.includes("password row present: no; form before: none"));
  const junk = await run("junk-value");
  assert.equal(junk.status, 1);
  assert.ok(junk.stdout.includes("STOP") && junk.stdout.includes("form before: junk"));
});
