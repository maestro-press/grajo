/**
 * Pre-listen boot for the `password` family (P1b PR 3b of the keyed-token-hashes design): convert the
 * legacy scrypt `salt:key` in `dashboard_settings.password_hash` to its keyed `p2$` form WITHOUT the
 * password, and alarm on an old-style value that appears afterwards.
 *
 * Same shape as `token-hmac-reports.js` (read that header first), with one row instead of many:
 *   1. Snapshot the legacy value into `secrets/password-pepper-rollback-<stamp>.json` (0600, atomic;
 *      `{v, family, key_id, created_at, rows:[{legacy}]}` — the scrypt hash the row already holds).
 *   2. Compare-and-swap `UPDATE … SET value = <p2$> WHERE key = 'password_hash' AND value = <legacy>`.
 *   3. `markConverted` (state file + `token_hmac_era:password` mirror).
 * CRASH RE-RUN: a snapshot without `converted_at` is pending; that boot converts only the value in
 * it (CAS) and alarms on any other old-style value, so a crash cannot launder a post-snapshot write.
 * NO ROW: the family is marked converted with 0 (the password-set marker decides locked vs first
 * run, unchanged). ALREADY `p2$`: nothing to convert, family marked. A value that is neither
 * `salt:key` nor `p2$` is junk: refused and alarmed, never aborts, family still marked.
 *
 * The era rules are `token-hmac-era-adopt.js`'s: a mirror-only era is adopted (and alarmed), never
 * converted; convert-versus-scan comes ONLY from the host state file (`hostEraRecorded`).
 * RETRIES: snapshot -> CAS -> mark is attempted up to four times (waits of 200 ms, 500 ms, 1 s between), but the
 * whole retry window is capped at 45 s (`RETRY_CAP_MS`): each attempt may itself wait up to the database's 30 s
 * busy_timeout, so without the cap the gateway could be held back from listening for about two minutes. Once a
 * FAILED attempt leaves more than the cap elapsed, no further attempt is made.
 * ANY OTHER FAILURE refuses legacy for the rest of this process (`forceRefusePasswordLegacy`),
 * records no era, and the next boot resumes. A lost or invalid key logs ONE line (text 3 below) and
 * the boot carries on. Console lines and audit rows only; never a value.
 */
import {
  closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  PASSWORD_FAMILY, TokenMacKeyError, ensureKey, legacyAlarm, markConverted, noteEraEvidence, pepperFromLegacy,
  tokenMacKeyPath,
} from "../../shared/token-mac.js";
import { ensureSecretsDir } from "../../shared/peer-credentials.js";
import { writeSetting } from "../dashboard/settings/registry.js";
import { auditLog } from "../../db.js";
import { adoptMirrorOnlyEra, hostEraRecorded } from "./token-hmac-era-adopt.js";
import {
  PASSWORD_ROW_REF, forceRefusePasswordLegacy, isLegacyPasswordHash, isPepperedPasswordHash, passwordFamilyConverted,
} from "../dashboard/password-pepper.js";

/** Waits before attempt 2, 3 and 4 of the conversion (a busy database or a held state lock is usually brief). */
export const RETRY_BACKOFF_MS = Object.freeze([200, 500, 1000]);
/**
 * Total time the retries may take. Each attempt can itself wait up to the database's 30 s busy_timeout,
 * so four attempts plus backoff could hold the gateway back from listening for about two minutes; once
 * a FAILED attempt leaves more than this much time elapsed, no further attempt is made.
 */
export const RETRY_CAP_MS = 45_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Its own prefix: no other era's rollback tool may read or block on these files. */
export const PASSWORD_ROLLBACK_PREFIX = "password-pepper-rollback-";
const SNAPSHOT_VERSION = 1;

/**
 * The gateway log line when the password key is lost at boot. DRAFT TEXT awaiting the owner's
 * approval (P1b PR 3b): the whole wording lives in this one function.
 */
export function passwordKeyLostLogLine(keyPath) {
  return `[token-hmac] the dashboard password cannot be checked: the key at ${keyPath} is missing or unreadable. `
    + "Stop the gateway, run node scripts/token-hmac.mjs --reset, then npm run reset-password, then start the gateway.";
}

const secretsDir = () => dirname(tokenMacKeyPath());
const stamp = (at = new Date()) => at.toISOString().replace(/[:.]/g, "-");

function writeSnapshot(name, body) {
  const dir = secretsDir();
  ensureSecretsDir(dir);
  const final = join(dir, name);
  const tmp = `${final}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(body, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, final);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dir, "r");
    fsyncSync(dfd);
    closeSync(dfd);
  } catch { /* best effort */ }
  return final;
}

/** The newest snapshot for this family and key (an empty one counts), or null. */
function pendingSnapshot(keyId) {
  const dir = secretsDir();
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.startsWith(PASSWORD_ROLLBACK_PREFIX) || !name.endsWith(".json")) continue;
    let body;
    let mtimeMs;
    try {
      mtimeMs = lstatSync(join(dir, name)).mtimeMs;
      body = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!body || body.v !== SNAPSHOT_VERSION || body.family !== PASSWORD_FAMILY || !Array.isArray(body.rows)) continue;
    if (keyId && body.key_id !== keyId) continue;
    const rows = body.rows
      .map((r) => (typeof r?.legacy === "string" ? r.legacy : ""))
      .filter((legacy) => isLegacyPasswordHash(legacy));
    if (!best || mtimeMs > best.mtimeMs) best = { name, rows, mtimeMs };
  }
  return best;
}

/** The `password_hash` value, or null when there is no row / no settings table. */
async function readRow(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value AS value FROM dashboard_settings WHERE key = 'password_hash'", args: [] });
    return rows.length ? String(rows[0].value ?? "") : null;
  } catch (err) {
    if (/no such table/i.test(String(err?.message || ""))) return null;
    throw err;
  }
}

async function markFamily(db, { count, rollbackFile, now }) {
  return markConverted(PASSWORD_FAMILY, {
    count,
    rollbackFile,
    at: (now || new Date()).toISOString(),
    writeSetting: (k, v, o) => writeSetting(db, k, v, o),
  });
}

/** One alarm per old-style or unprovable value found AFTER the conversion (a row reference, never a value). */
function alarmOnValue(value, audit) {
  if (value === null || isPepperedPasswordHash(value)) return 0;
  legacyAlarm(PASSWORD_FAMILY, PASSWORD_ROW_REF, { audit });
  return 1;
}

async function convertFamily(db, { key, audit, now, runTransaction, writeSnapshot: writeSnapshotFor }) {
  const inTransaction = typeof runTransaction === "function" ? runTransaction : (runner) => db.runTransaction(runner);
  const snapshot = typeof writeSnapshotFor === "function" ? writeSnapshotFor : writeSnapshot;
  const pending = pendingSnapshot(key.id);
  let snapshotLegacy = [];
  let rollbackName = null;
  if (pending) {
    snapshotLegacy = pending.rows;
    rollbackName = pending.name;
    console.warn(
      `[token-hmac] resuming an interrupted conversion of ${PASSWORD_FAMILY} from secrets/${pending.name}: `
      + "only the value in that snapshot is converted; any other old-style value stays and is reported.",
    );
  } else {
    const current = await readRow(db);
    if (current === null || isPepperedPasswordHash(current) || !isLegacyPasswordHash(current)) {
      // No row (the password-set marker decides locked vs first run), already keyed, or junk: nothing
      // to snapshot. Junk is refused and alarmed below, never converted.
      const alarms = alarmOnValue(current, audit);
      const mark = await markFamily(db, { count: 0, rollbackFile: null, now });
      return {
        family: PASSWORD_FAMILY, state: "converted", count: 0, rollbackFile: null, alarms, changed: mark.changed,
        form: current === null ? "none" : isPepperedPasswordHash(current) ? "p2" : "junk",
      };
    }
    rollbackName = `${PASSWORD_ROLLBACK_PREFIX}${stamp(now)}.json`;
    snapshotLegacy = [current];
    try {
      snapshot(rollbackName, {
        v: SNAPSHOT_VERSION,
        family: PASSWORD_FAMILY,
        key_id: key.id,
        created_at: (now || new Date()).toISOString(),
        rows: [{ legacy: current }],
      });
    } catch (err) {
      return { family: PASSWORD_FAMILY, state: "skipped", reason: `secrets/ is not writable (${err.code || err.message})` };
    }
  }

  let count = 0;
  await inTransaction((run) => {
    for (const legacy of snapshotLegacy) {
      const res = run({
        sql: "UPDATE dashboard_settings SET value = ?, updated_at = datetime('now') WHERE key = 'password_hash' AND value = ?",
        args: [pepperFromLegacy(legacy), legacy],
      });
      if ((Number(res?.rowsAffected) || 0) > 0) count += 1;
    }
  });

  // Whatever the row holds now that is not a keyed value was not converted by this run: it is refused.
  const alarms = alarmOnValue(await readRow(db), audit);
  const mark = await markFamily(db, { count, rollbackFile: rollbackName, now });
  return { family: PASSWORD_FAMILY, state: "converted", count, rollbackFile: rollbackName, alarms, changed: mark.changed, form: "legacy" };
}

async function scanConvertedFamily(db, { audit }) {
  const value = await readRow(db);
  return { family: PASSWORD_FAMILY, state: "converted", scan: true, alarms: alarmOnValue(value, audit) };
}

/**
 * Run the boot: evidence → key → convert or scan.
 *
 * `runTransaction` and `writeSnapshot` are TEST seams. Never throws for a key problem.
 *
 * @returns {Promise<{key: "ok"|"lost"|"invalid", keyPath: string, family: object|null,
 *          converted: number, alarms: number}>}
 */
export async function runPasswordPepperBoot({
  db, now = new Date(), audit, runTransaction, writeSnapshot: writeSnapshotFor, adoptEra = adoptMirrorOnlyEra,
  backoffMs = RETRY_BACKOFF_MS, capMs = RETRY_CAP_MS, clock = () => Date.now(),
} = {}) {
  if (!db) throw new TypeError("runPasswordPepperBoot needs a crow.db client");
  const auditFn = typeof audit === "function" ? audit : (eventType, details) => auditLog(db, eventType, { details });
  const keyPath = tokenMacKeyPath();

  // An era recorded ONLY in the (bot-writable) database is adopted into the host state file before
  // anything decides between converting and scanning.
  await adoptEra(PASSWORD_FAMILY, {
    db, audit: auditFn, now, hasPendingSnapshot: (keyId) => Boolean(pendingSnapshot(keyId)),
  });

  let mirrorConverted = false;
  try {
    mirrorConverted = await passwordFamilyConverted(db);
  } catch {
    mirrorConverted = true;
  }
  // The password has no `h1.` values of its own; the other families' boots ran first and recorded
  // their evidence for this process, and a state file that exists already counts as "lost".
  noteEraEvidence({ mirrorConverted, h1ValuesExist: false });

  let key;
  try {
    key = ensureKey({ allowCreate: true, mirrorConverted, h1ValuesExist: false });
  } catch (err) {
    if (err instanceof TokenMacKeyError) {
      console.error(passwordKeyLostLogLine(keyPath));
      // A lost key with the family not yet converted: a legacy value is what a bot plants, so it is
      // not accepted in this process.
      forceRefusePasswordLegacy();
      return { key: err.state === "lost" ? "lost" : "invalid", keyPath, family: null, converted: 0, alarms: 0 };
    }
    throw err;
  }

  let result;
  try {
    // The DECISION is the host state file alone; the validators keep the fail-closed check.
    const isConverted = hostEraRecorded(PASSWORD_FAMILY);
    if (isConverted) {
      result = await scanConvertedFamily(db, { audit: auditFn });
    } else {
      // snapshot -> CAS -> mark, retried: a transient failure (SQLITE_BUSY from a running bot, a held
      // state lock) must not refuse the owner's real, still-legacy password until a restart.
      const started = clock();
      for (let attempt = 0; ; attempt += 1) {
        let failure = null;
        try {
          result = await convertFamily(db, { key, audit: auditFn, now, runTransaction, writeSnapshot: writeSnapshotFor });
          if (result.state !== "skipped") break;
          failure = new Error(result.reason);
        } catch (err) {
          failure = err;
          result = undefined;
        }
        if (attempt >= backoffMs.length || clock() - started > capMs) {
          if (result?.state === "skipped") break; // handled below
          throw failure;
        }
        // eslint-disable-next-line no-await-in-loop -- sequential retries are the point
        await sleep(backoffMs[attempt]);
      }
    }
  } catch (err) {
    forceRefusePasswordLegacy();
    console.error(
      `[token-hmac] the ${PASSWORD_FAMILY} conversion failed (${err?.message || err}); an old-style password value is `
      + "REFUSED for the rest of this process and nothing was recorded. Restarting the gateway retries the "
      + "conversion from its snapshot.",
    );
    return {
      key: "ok", keyPath, family: { family: PASSWORD_FAMILY, state: "failed", reason: String(err?.message || err) },
      converted: 0, alarms: 0,
    };
  }

  if (result.state === "converted" && result.count) {
    console.log(`[token-hmac] converted ${PASSWORD_FAMILY}: the dashboard password, snapshot secrets/${result.rollbackFile}`);
  } else if (result.state === "skipped") {
    forceRefusePasswordLegacy();
    console.warn(
      `[token-hmac] skipped the ${PASSWORD_FAMILY} conversion: ${result.reason}; an old-style password is `
      + "REFUSED for the rest of this process. Restarting the gateway retries the conversion.",
    );
  }
  if (result.alarms) {
    console.warn(
      `[token-hmac] ${PASSWORD_FAMILY}: an old-style or unrecognised password value was found after the conversion — `
      + "it was refused, not converted.",
    );
  }
  return { key: "ok", keyPath, family: result, converted: result.count || 0, alarms: result.alarms || 0 };
}
