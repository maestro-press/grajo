/**
 * The dashboard password's keyed (`p2$`) verifier — the ONE place that decides whether a stored
 * `dashboard_settings.password_hash` value accepts a presented password, and the ONE place that mints a
 * stored value for a new one (P1b PR 3b of the keyed-token-hashes design, family `password`).
 *
 * WHY. `password_hash` is a global settings row a contained bot can write. As bare scrypt `salt:key`
 * it could replace the value with scrypt(its own password) and sign in as the owner. The stored form
 * is now `p2$<salt>$<mac>`: the MAC is keyed by `<CROW_HOME>/secrets/token-hmac.key`
 * (`servers/shared/token-mac.js`, "the password pepper"), so nothing without the key can mint one.
 *
 * THE RULES (every reader goes through `checkPassword`):
 *   - `p2$…`                    -> the keyed check (`verifyPepperPassword`). A lost or unusable key is
 *                                  its own answer (`keyUnavailable`), never "wrong password".
 *   - legacy `salt:key` (scrypt) -> accepted ONLY while the `password` family is not converted (state
 *                                  file OR the DB mirror, failing closed; never a literal). After the
 *                                  conversion it is refused and alarmed (`token_legacy_form`
 *                                  `{family:"password"}`, a row reference only, never a value).
 *   - anything else             -> refused.
 *
 * WRITERS (`mintPasswordHash`, used by `setPassword` and `scripts/reset-password.js`): scrypt as
 * before, then the MAC. With the key lost or unusable they throw `PasswordKeyUnavailableError` and
 * write nothing; a key is created only on a box that has no era evidence at all (a brand-new
 * install), through the same rule every other family uses.
 *
 * REACHABILITY. This module holds the MAC key through token-mac, so a bot entry must never reach it
 * (`tests/bot-seed-import-guard.test.js`).
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { createDbClient, auditLog } from "../../db.js";
import {
  PASSWORD_FAMILY, TokenMacKeyError, ensureKey, eraSettingKey, familyConverted, keyState, legacyAlarm,
  parsePepper, pepperPassword, verifyPepperPassword,
} from "../../shared/token-mac.js";
import { readLocalInstanceIdOrNull } from "../../shared/crow-home.js";
import { readSetting } from "./settings/registry.js";

export { PASSWORD_FAMILY };

/** The error text a key-lost sign-in carries internally. The sign-in page shows `login.keyUnavailable` instead. */
export const KEY_LOST_LOGIN_ERROR = "Password key unavailable.";

/** The row reference an alarm names (never the stored value). */
export const PASSWORD_ROW_REF = "password_hash";

/** Today's stored form: scrypt `<hex salt>:<64-byte key as 128 hex>`. */
const LEGACY_PASSWORD = /^[0-9a-fA-F]+:[0-9a-fA-F]{128}$/;

/** True for a legacy scrypt `salt:key` value. */
export function isLegacyPasswordHash(value) {
  return typeof value === "string" && LEGACY_PASSWORD.test(value);
}

/** True for a keyed `p2$` value (any key). */
export function isPepperedPasswordHash(value) {
  return parsePepper(value) !== null;
}

/** The password key is missing, lost or unusable: a password cannot be checked or saved. */
export class PasswordKeyUnavailableError extends Error {
  constructor(state = "lost") {
    super("The dashboard password key is missing or unreadable.");
    this.name = "PasswordKeyUnavailableError";
    this.code = "PASSWORD_KEY_UNAVAILABLE";
    this.state = state;
  }
}

const scryptHex = (password, salt) => new Promise((resolve, reject) => {
  scrypt(String(password), salt, 64, (err, key) => (err ? reject(err) : resolve(key)));
});

// ─── the era ────────────────────────────────────────────────────────────────

const forcedLegacyRefusal = new Set();

/** Refuse legacy `salt:key` values for the rest of THIS process (the boot converter's failure path). */
export function forceRefusePasswordLegacy() {
  forcedLegacyRefusal.add(PASSWORD_FAMILY);
}

/** Test seam: forget the in-process refusal (and its one-line notice). */
export function forgetForcedPasswordLegacyRefusal() {
  forcedLegacyRefusal.clear();
  forcedNoticeLogged = false;
}

let forcedNoticeLogged = false;

/** One line per process (no value) when a forced refusal turns away a sign-in. */
function noteForcedRefusal() {
  if (forcedNoticeLogged) return;
  forcedNoticeLogged = true;
  console.warn("[token-hmac] password conversion did not finish this boot; restart the gateway to retry");
}

async function mirrorReader(db, key) {
  try {
    return await readSetting(db, key);
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ""))) return null;
    throw err;
  }
}

/** `familyConverted` with the DB mirror wired to this client and the process-local refusal first. */
export async function passwordFamilyConverted(db, { ignoreForced = false } = {}) {
  if (!ignoreForced && forcedLegacyRefusal.has(PASSWORD_FAMILY)) return true;
  return familyConverted(PASSWORD_FAMILY, { readSetting: (key) => mirrorReader(db, key) });
}

// ─── the check ──────────────────────────────────────────────────────────────

/** `true` when the key is loaded or loadable (never creates one). */
export function passwordKeyUsable() {
  try {
    ensureKey({ allowCreate: false });
    return true;
  } catch (err) {
    if (err instanceof TokenMacKeyError) return false;
    throw err;
  }
}

/**
 * The key is unusable AND the box is not brand new (a state file or an era says a key existed): a lost
 * key, not a fresh install. A fresh box that never had a key is not "lost".
 */
function keyLost() {
  if (passwordKeyUsable()) return false;
  try {
    return keyState() !== "first-boot";
  } catch {
    return true;
  }
}

/**
 * Does `stored` accept `password`? One answer for every reader (sign-in, step-up, the settings
 * password change).
 *
 * @param {string} password
 * @param {string} stored the `password_hash` value
 * @param {{ db?: object }} [opts] a client for the era mirror and the audit row; one is opened (and
 *        closed) when none is given
 * @returns {Promise<{ ok: boolean, keyUnavailable?: boolean, legacyRefused?: boolean }>}
 */
export async function checkPassword(password, stored, { db } = {}) {
  if (typeof stored !== "string" || stored === "") return { ok: false };
  if (isPepperedPasswordHash(stored)) {
    if (!passwordKeyUsable()) return { ok: false, keyUnavailable: true };
    return { ok: (await verifyPepperPassword(password, stored)) === true };
  }
  const own = db ? null : createDbClient();
  const client = db || own;
  const audits = [];
  try {
    const lost = keyLost();
    // A GENUINE era (state file or mirror) is a forgery alarm. A boot's forced refusal (its conversion did
    // not finish) is NOT: the value may be the owner's own, so it is neither alarmed nor blamed on a bot.
    if (await passwordFamilyConverted(client, { ignoreForced: true })) {
      // Something without the key wrote this value (a bot with write access to crow.db): refuse and
      // alarm. Never a value in the audit row. The audit is awaited below, before a client this
      // function opened is closed.
      legacyAlarm(PASSWORD_FAMILY, PASSWORD_ROW_REF, {
        audit: (eventType, details) => {
          const pending = auditLog(client, eventType, { details });
          audits.push(pending);
          return pending;
        },
      });
      return lost ? { ok: false, legacyRefused: true, keyUnavailable: true } : { ok: false, legacyRefused: true };
    }
    // The key is LOST (the state records that one existed) and this family is not converted yet: the
    // legacy value is exactly what a bot with crow.db access plants, so it is not accepted.
    if (lost) return { ok: false, keyUnavailable: true };
    if (forcedLegacyRefusal.has(PASSWORD_FAMILY)) {
      noteForcedRefusal();
      return { ok: false, forced: true };
    }
    if (!isLegacyPasswordHash(stored)) return { ok: false };
    const at = stored.indexOf(":");
    const salt = stored.slice(0, at);
    const expected = Buffer.from(stored.slice(at + 1), "hex");
    let derived;
    try {
      derived = await scryptHex(password, salt);
    } catch {
      return { ok: false };
    }
    return { ok: expected.length === derived.length && timingSafeEqual(expected, derived) };
  } finally {
    await Promise.allSettled(audits);
    if (own) own.close();
  }
}

// ─── the writer ─────────────────────────────────────────────────────────────

/** The password family's mirror, read straight from the two stores (no instance id is invented). */
async function readMirrorRaw(db) {
  const key = eraSettingKey(PASSWORD_FAMILY);
  const localId = readLocalInstanceIdOrNull();
  if (localId) {
    const o = await db.execute({
      sql: "SELECT value FROM dashboard_settings_overrides WHERE key = ? AND instance_id = ?", args: [key, localId],
    });
    if (o.rows[0]?.value !== undefined) return o.rows[0].value;
  }
  const g = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = ?", args: [key] });
  return g.rows[0]?.value ?? null;
}

/** Era evidence for a key-less box: true when ANY could not be ruled out ("could not tell" is true). */
async function eraEvidence(db) {
  let mirrorConverted;
  try {
    mirrorConverted = await familyConverted(PASSWORD_FAMILY, {
      readSetting: async (key) => (key === eraSettingKey(PASSWORD_FAMILY) ? readMirrorRaw(db) : null),
    });
  } catch {
    mirrorConverted = true;
  }
  let h1ValuesExist;
  try {
    const { rows } = await db.execute({ sql: "SELECT 1 AS present FROM oauth_tokens WHERE token LIKE 'h1.%' LIMIT 1", args: [] });
    h1ValuesExist = rows.length > 0;
  } catch (err) {
    h1ValuesExist = !/no such table/i.test(String(err?.message || ""));
  }
  return { mirrorConverted: mirrorConverted === true, h1ValuesExist };
}

/**
 * The key for a WRITE. Created only on a true first boot (no state file, no mirror, no `h1.` value);
 * a lost or unusable key throws `PasswordKeyUnavailableError`, never a replacement.
 *
 * @param {object} db any client with `.execute` (the era evidence is read through it)
 */
export async function ensurePasswordKey(db) {
  try {
    return ensureKey({ allowCreate: false });
  } catch (err) {
    if (!(err instanceof TokenMacKeyError)) throw err;
    if (err.state !== "missing") throw new PasswordKeyUnavailableError(err.state);
  }
  const evidence = await eraEvidence(db);
  if (evidence.mirrorConverted || evidence.h1ValuesExist) {
    throw new PasswordKeyUnavailableError("lost");
  }
  try {
    return ensureKey({ allowCreate: true, mirrorConverted: false, h1ValuesExist: false });
  } catch (err) {
    if (err instanceof TokenMacKeyError) throw new PasswordKeyUnavailableError(err.state);
    throw err;
  }
}

/**
 * Scrypt a new password and return its stored `p2$` form.
 *
 * @param {string} password
 * @param {{ db: object }} opts a client (era evidence for a brand-new box)
 * @throws {PasswordKeyUnavailableError} when the key is missing, lost or unusable; nothing is stored
 */
export async function mintPasswordHash(password, { db } = {}) {
  if (!db) throw new TypeError("mintPasswordHash needs a database client");
  await ensurePasswordKey(db);
  const salt = randomBytes(16).toString("hex");
  const key = await scryptHex(password, salt);
  try {
    return pepperPassword(key.toString("hex"), { salt });
  } catch (err) {
    if (err instanceof TokenMacKeyError) throw new PasswordKeyUnavailableError(err.state);
    throw err;
  }
}
