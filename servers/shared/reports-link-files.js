/**
 * The two addresses a report mail's links are built on, as owner files (never crow.db):
 *
 *   <CROW_HOME>/secrets/reports-public-origin.json   {"origin": "https://reports.example.com"}
 *     the origin a tier `a`/`b` recipient's public `/r/<token>` link is built on;
 *   <CROW_HOME>/secrets/reports-dashboard-base.json  {"base": "https://crow.example.ts.net:8444"}
 *     the base a tier `c` recipient's dashboard run-page link is built on, when the operator's
 *     `CROW_DASHBOARD_URL` is not set.
 *
 * WHY NOT crow.db: both used to be read from rows a contained bot can write (`dashboard_settings`
 * `reports.public_origin`, and this instance's own `crow_instances.gateway_url`), so a bot could point
 * every link in the owner's report mail at its own host. Each file is written by its owner CLI
 * (`scripts/cli/reports-public-origin.mjs`, `scripts/cli/reports-dashboard-base.mjs`) or by the owner
 * settings block (Settings → Remote tool exposure → "Public report links"), and read with the
 * private-list reader's checks (`readOwnerSecretText`). A missing file is "not set"; an unusable one is
 * also "not set", with one warning per process. HOST-SIDE, dependency-free.
 *
 * ONE WRITER: the CLI body (`scripts/cli/reports-link-files-cli.mjs`) and the owner settings route both
 * call the `writeReportsLinkFile` / `clearReportsLinkFile` pair below (and the public-origin wrappers),
 * so the safe-file rules — a real 0700 secrets directory this user owns, a 0600 file, fsync + atomic
 * rename, an exact address only — are written in ONE place. Nothing here touches crow.db.
 *
 * THE LEGACY PROMPT'S RECORD (`readReportsPublicOriginLegacy` and the small writers below) is a marker
 * file beside the origin file, for the same reason: the old bot-writable `dashboard_settings`
 * `reports.public_origin` row is SNAPSHOT ONCE, at the first gateway boot after this update
 * (`writeReportsPublicOriginLegacy`), and from then on the settings page offers the owner the SNAPSHOT's
 * value — never a live read of a row a bot can still write. The same file records the owner's answer
 * (`resolvedAt` / `resolution`) and the bell's once-only claim (`bellAt`), so no `dashboard_settings` key
 * is involved at all. Nothing here ever deletes the old row: it is already ignored by `publicOriginOf`,
 * and this module never writes crow.db.
 */
import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readOwnerSecretText } from "./reports-private-scope.js";
import { withSecretsFileLock } from "./secrets-file-lock.js";

export const REPORTS_PUBLIC_ORIGIN_FILE = "reports-public-origin.json";
export const REPORTS_DASHBOARD_BASE_FILE = "reports-dashboard-base.json";
/**
 * THE BOOT SNAPSHOT of the old `dashboard_settings` `reports.public_origin` row, written ONCE per install
 * at the first boot after this update and never rewritten (except for the owner's answer and the bell's
 * claim, which are merged into it):
 *   {"seenAt": "<ISO>", "value": "https://…" | null,
 *    "resolvedAt": "<ISO>" | null, "resolution": "used" | "ignored" | null, "bellAt": "<ISO>" | null}
 */
export const REPORTS_PUBLIC_ORIGIN_LEGACY_FILE = "reports-public-origin-legacy.json";
/**
 * The run-1 Ignore marker. NOTHING WRITES IT ANY MORE (the answer goes into the boot snapshot's
 * `resolution`); a file left by an earlier version still counts as "the owner answered Ignore".
 */
export const REPORTS_PUBLIC_ORIGIN_IGNORED_FILE = "reports-public-origin-legacy-ignored.json";
/**
 * The LEGACY `dashboard_settings` key the public origin used to live in. Nothing reads it for link
 * building any more (`publicOriginOf` ignores it with one warning); the settings block only offers its
 * value to the owner once, and never deletes the row.
 */
export const REPORTS_PUBLIC_ORIGIN_SETTING_KEY = "reports.public_origin";
const MAX_BYTES = 4096;
const SECRETS_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * `value` when it is EXACTLY an https origin (scheme, host, optional port; no path, no trailing slash, no
 * query, no fragment, no credentials), else null.
 */
export function exactHttpsOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin === value ? value : null;
}

/**
 * `value` when it is exactly a dashboard base: an http(s) URL with a host and an optional path, no
 * trailing slash, no query, no fragment, no credentials. Else null.
 */
export function exactDashboardBase(value) {
  if (typeof value !== "string" || !value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const normal = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  return normal === value ? value : null;
}

const warned = new Set();

export function warnOnce(name, message, warn) {
  if (warned.has(name)) return;
  warned.add(name);
  (warn || ((m) => console.warn(m)))(message);
}

function readValue({ crowHome, fileName, key, check, warn }) {
  let home;
  try {
    home = typeof crowHome === "function" ? crowHome() : crowHome;
  } catch {
    home = null;
  }
  const file = readOwnerSecretText(home, fileName, MAX_BYTES);
  if (file.missing) return { value: null, fault: null };
  let fault = file.fault;
  let value = null;
  if (!fault) {
    try {
      const parsed = JSON.parse(file.raw);
      value = parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? check(parsed[key]) : null;
      if (value == null) fault = `its "${key}" is not an exact address`;
    } catch {
      fault = "it is not valid JSON";
    }
  }
  if (fault) {
    warnOnce(fileName, `[reports] ${fileName} is unusable (${fault}); it is treated as not set`, warn);
    return { value: null, fault };
  }
  return { value, fault: null };
}

/** The owner's public report origin, or null. @returns {{value: string|null, fault: string|null}} */
export function readReportsPublicOrigin({ crowHome, warn } = {}) {
  return readValue({ crowHome, fileName: REPORTS_PUBLIC_ORIGIN_FILE, key: "origin", check: exactHttpsOrigin, warn });
}

/** The owner's dashboard link base, or null. @returns {{value: string|null, fault: string|null}} */
export function readReportsDashboardBase({ crowHome, warn } = {}) {
  return readValue({ crowHome, fileName: REPORTS_DASHBOARD_BASE_FILE, key: "base", check: exactDashboardBase, warn });
}

/** Test seam: forget which warnings were shown. */
export function resetReportsLinkFileWarnings() {
  warned.clear();
}

/* ------------------------------------------------------------------- the one writer */

/** The home a caller passed, or null when it passed none (never a guess at this box's home). */
function resolveHome(crowHome) {
  try {
    const home = typeof crowHome === "function" ? crowHome() : crowHome;
    return typeof home === "string" && home !== "" ? home : null;
  } catch {
    return null;
  }
}

/**
 * `<home>/secrets`, created 0700 when it is absent. An existing one that fails the checks is refused —
 * never repaired, never written through (a symlink, another user's directory, or a loosened mode).
 * The refusal messages are the ones the CLI has always printed through its `could not write it (...)`
 * line, so its output is unchanged.
 */
function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  try {
    mkdirSync(dir, { mode: SECRETS_MODE });
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("the secrets directory is not a real directory");
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new Error("the secrets directory is not owned by this user");
  if ((Number(st.mode) & 0o777) !== SECRETS_MODE) throw new Error("the secrets directory is not mode 0700");
  return dir;
}

/** fsync a directory, so a rename into it survives a crash where the platform supports it. */
function fsyncDir(dir) {
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    /* not supported here */
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
  }
}

/** Write `body` to `fileName` (0600) through a per-writer temp file: fsync, rename, fsync the dir. */
function writeAtomic(home, fileName, body) {
  const dir = ensureSecretsDir(home);
  const tmp = join(dir, `.${fileName}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", FILE_MODE);
  try {
    writeSync(fd, `${JSON.stringify(body, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, fileName));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  fsyncDir(dir);
}

/**
 * Write `body` to `fileName` only if the file does not exist yet (`link` is the create: a second writer
 * loses with EEXIST and changes nothing). Returns true when THIS call created it.
 */
function writeAtomicExclusive(home, fileName, body) {
  const dir = ensureSecretsDir(home);
  const tmp = join(dir, `.${fileName}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", FILE_MODE);
  try {
    writeSync(fd, `${JSON.stringify(body, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  let created = false;
  try {
    linkSync(tmp, join(dir, fileName));
    created = true;
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
  fsyncDir(dir);
  return created;
}

/**
 * Write one owner link file (`{ [key]: value }`) atomically, 0600, in a 0700 secrets directory. What a
 * file may hold is the caller's decision (the CLI checks first, and the public-origin wrapper below
 * checks too), so nothing invalid is ever written.
 *
 * @throws `ReportsLinkHomeUnavailable` when no Crow home was resolved, or the filesystem error a secrets
 *   directory this store refuses raises.
 */
export function writeReportsLinkFile({ crowHome } = {}, { fileName, key, value } = {}) {
  const home = resolveHome(crowHome);
  if (!home) {
    throw Object.assign(new Error("no Crow home was resolved"), { code: "ReportsLinkHomeUnavailable" });
  }
  writeAtomic(home, fileName, { [key]: value });
}

/**
 * Remove one owner link file. Absent is fine (`false`). A secrets directory that fails the checks is
 * refused, so nothing is unlinked through a path this store would not read.
 */
export function clearReportsLinkFile({ crowHome } = {}, { fileName } = {}) {
  const home = resolveHome(crowHome);
  if (!home) {
    throw Object.assign(new Error("no Crow home was resolved"), { code: "ReportsLinkHomeUnavailable" });
  }
  const dir = join(home, "secrets");
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("the secrets directory is not a real directory");
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new Error("the secrets directory is not owned by this user");
  if ((Number(st.mode) & 0o777) !== SECRETS_MODE) throw new Error("the secrets directory is not mode 0700");
  try {
    unlinkSync(join(dir, fileName));
  } catch (err) {
    if (err && err.code === "ENOENT") return false;
    throw err;
  }
  fsyncDir(dir);
  return true;
}

/**
 * Save the public report origin, or throw `ReportsLinkValueInvalid` when `value` is not exactly an https
 * origin (no path, no query, no credentials). The settings route and the CLI both reach this.
 * @returns {string} the exact origin that was written
 */
export function writeReportsPublicOrigin({ crowHome } = {}, value) {
  const origin = exactHttpsOrigin(typeof value === "string" ? value.trim() : value);
  if (!origin) {
    throw Object.assign(new Error("not an exact https origin"), { code: "ReportsLinkValueInvalid" });
  }
  writeReportsLinkFile({ crowHome }, { fileName: REPORTS_PUBLIC_ORIGIN_FILE, key: "origin", value: origin });
  return origin;
}

/** Remove the public report origin file (absent is fine). */
export function clearReportsPublicOrigin({ crowHome } = {}) {
  return clearReportsLinkFile({ crowHome }, { fileName: REPORTS_PUBLIC_ORIGIN_FILE });
}

/**
 * The run-1 Ignore marker: was the "address from before" prompt answered Ignore by an OLDER version?
 *
 * A PRESENT file whose bytes say `{"ignored": true}` is the answer; a missing file is "no". An unreadable
 * or unusable one is also "no" — the prompt shows again rather than silently accepting a value nobody
 * reviewed — with one warning per process. Nothing writes this file any more (`resolveReportOriginLegacy`
 * below records today's answer in the boot snapshot); it is read so an install that answered Ignore in
 * run 1 does not see the prompt again.
 */
export function readLegacyOriginDismissed({ crowHome, warn } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return false;
  const file = readOwnerSecretText(home, REPORTS_PUBLIC_ORIGIN_IGNORED_FILE, MAX_BYTES);
  if (file.missing || !file.raw) return false;
  try {
    const parsed = JSON.parse(file.raw);
    if (parsed != null && typeof parsed === "object" && parsed.ignored === true) return true;
  } catch {
    /* an unparseable marker is no marker */
  }
  warnOnce(REPORTS_PUBLIC_ORIGIN_IGNORED_FILE,
    `[reports] ${REPORTS_PUBLIC_ORIGIN_IGNORED_FILE} is unusable; the old address is offered again`, warn);
  return false;
}

/* --------------------------------------------------- the boot snapshot of the old row */

/** The answers the settings page may record (`resolution`), or null while the owner has not chosen. */
export const REPORTS_PUBLIC_ORIGIN_LEGACY_RESOLUTIONS = Object.freeze(["used", "ignored"]);

const EMPTY_LEGACY = Object.freeze({
  present: false, value: null, seenAt: null, resolvedAt: null, resolution: null, bellAt: null, fault: null,
});
/** The longest value a snapshot may hold: far more than an exact https origin, small enough to always read. */
const MAX_LEGACY_VALUE = 512;

/** An optional string field of the snapshot, or null; `undefined` marks a malformed one. */
function optionalText(value) {
  if (value == null) return null;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || null;
}

/**
 * Read the boot snapshot: `{present, value, seenAt, resolvedAt, resolution, bellAt, fault}`.
 *
 * A MISSING file is `{present: false}`: this install has not booted this version yet, so there is nothing
 * to offer and nothing to ring (fail closed — never a live read of the bot-writable row). An unusable one
 * is `{present: true, fault, value: null}`: the page shows no prompt and the bell stays silent, with one
 * warning per process. A run-1 Ignore marker is reported as `resolution: "ignored"` (migration), without
 * rewriting the snapshot.
 */
export function readReportsPublicOriginLegacy({ crowHome, warn } = {}) {
  const home = resolveHome(crowHome);
  if (!home) return { ...EMPTY_LEGACY };
  const file = readOwnerSecretText(home, REPORTS_PUBLIC_ORIGIN_LEGACY_FILE, MAX_BYTES);
  if (file.missing) return { ...EMPTY_LEGACY };
  let fault = file.fault;
  let record = { ...EMPTY_LEGACY, present: true };
  if (!fault) {
    let parsed = null;
    try { parsed = JSON.parse(file.raw); } catch { fault = "it is not valid JSON"; }
    if (!fault) {
      if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
        fault = "it is not a JSON object";
      } else {
        const value = optionalText(parsed.value);
        const seenAt = optionalText(parsed.seenAt);
        const resolvedAt = optionalText(parsed.resolvedAt);
        const resolution = optionalText(parsed.resolution);
        const bellAt = optionalText(parsed.bellAt);
        if (value === undefined) fault = 'its "value" is not an address';
        else if (resolution === undefined || (resolution != null && !REPORTS_PUBLIC_ORIGIN_LEGACY_RESOLUTIONS.includes(resolution))) {
          fault = 'its "resolution" is not an answer';
        } else {
          record = { present: true, value, seenAt, resolvedAt, resolution, bellAt, fault: null };
        }
      }
    }
  }
  if (fault) {
    warnOnce(REPORTS_PUBLIC_ORIGIN_LEGACY_FILE,
      `[reports] ${REPORTS_PUBLIC_ORIGIN_LEGACY_FILE} is unusable (${fault}); no old address is offered and nothing is announced`, warn);
    return { ...EMPTY_LEGACY, present: true, fault };
  }
  // MIGRATION: run 1 kept Ignore in its own marker. It still means the owner answered.
  if (!record.resolution && readLegacyOriginDismissed({ crowHome: home, warn })) {
    record = { ...record, resolution: "ignored" };
  }
  return record;
}

/**
 * Take the one-time snapshot of the old `dashboard_settings` `reports.public_origin` row.
 *
 * Writes `{seenAt, value}` ONLY when the file does not exist yet, so the value the prompt offers is
 * fixed at the first boot after this update for the whole life of the install: a row a bot creates later
 * can never become an offer. `value` is the row's trimmed value (null when there is no row or it is
 * empty) — not validated as an address, because Use validates it and shows the approved "bad address"
 * line. A value too long to be an exact https origin is stored as null instead of a snapshot too big to
 * read, so the file always stays usable. Returns `{written, record}`; a present snapshot is left exactly
 * as it is.
 */
export function writeReportsPublicOriginLegacy({ crowHome } = {}, { value = null, seenAt = new Date().toISOString() } = {}) {
  const home = resolveHome(crowHome);
  if (!home) {
    throw Object.assign(new Error("no Crow home was resolved"), { code: "ReportsLinkHomeUnavailable" });
  }
  const trimmed = value == null ? "" : String(value).trim();
  const text = trimmed && trimmed.length <= MAX_LEGACY_VALUE ? trimmed : null;
  const written = writeAtomicExclusive(home, REPORTS_PUBLIC_ORIGIN_LEGACY_FILE, {
    seenAt,
    value: text,
    resolvedAt: null,
    resolution: null,
    bellAt: null,
  });
  return { written, record: readReportsPublicOriginLegacy({ crowHome: home }) };
}

/**
 * Merge a change into an existing snapshot, as one read-modify-write under the cross-process lock (the
 * lock file is `<snapshot>.lock` beside it): two gateways on one install cannot both claim the bell, and
 * an owner answer cannot be lost to a concurrent write.
 *
 * `mutate(current)` answers the fields to change (`resolvedAt`, `resolution`, `bellAt`), or null to write
 * nothing. A missing or unusable snapshot is null — there is nothing to record into, and this fails closed
 * rather than create one (only the boot snapshot creates the file).
 */
export async function updateReportsPublicOriginLegacy({ crowHome, warn } = {}, mutate) {
  const home = resolveHome(crowHome);
  if (!home) return null;
  if (!readReportsPublicOriginLegacy({ crowHome: home, warn }).present) return null;
  const path = join(home, "secrets", REPORTS_PUBLIC_ORIGIN_LEGACY_FILE);
  return withSecretsFileLock(path, async () => {
    const current = readReportsPublicOriginLegacy({ crowHome: home, warn });
    if (!current.present || current.fault) return null;
    const next = await mutate({ ...current });
    if (!next) return current;
    // A field the caller did not name keeps what is stored; a field it named as null is cleared (that is
    // how a failed bell gives its claim back).
    const merged = (name) => (Object.hasOwn(next, name) ? (next[name] ?? null) : (current[name] ?? null));
    writeAtomic(home, REPORTS_PUBLIC_ORIGIN_LEGACY_FILE, {
      seenAt: current.seenAt,
      value: current.value,
      resolvedAt: merged("resolvedAt"),
      resolution: merged("resolution"),
      bellAt: merged("bellAt"),
    });
    return readReportsPublicOriginLegacy({ crowHome: home, warn });
  });
}

/**
 * Record the owner's answer to the "address from before" prompt (`used` | `ignored`) in the snapshot, so
 * the prompt stops and both answers live somewhere a bot cannot write. Returns the new record, or null
 * when there is no snapshot to record into.
 */
export async function resolveReportOriginLegacy({ crowHome, warn } = {}, resolution, { at = new Date().toISOString() } = {}) {
  if (!REPORTS_PUBLIC_ORIGIN_LEGACY_RESOLUTIONS.includes(resolution)) return null;
  return updateReportsPublicOriginLegacy({ crowHome, warn }, () => ({ resolution, resolvedAt: at }));
}

/**
 * Claim the bell in the snapshot: `{claimed, record}`. Claimed only when the snapshot exists and holds no
 * `bellAt` yet; the claim is written BEFORE the notification is created, so a second boot (or a second
 * gateway on this install) cannot ring it too.
 */
export async function claimReportOriginLegacyBell({ crowHome, warn } = {}, { at = new Date().toISOString() } = {}) {
  let claimed = false;
  const record = await updateReportsPublicOriginLegacy({ crowHome, warn }, (current) => {
    if (current.bellAt) return null;
    claimed = true;
    return { bellAt: at };
  });
  return { claimed: claimed && Boolean(record), record };
}

/** Give the bell's claim back (a send that failed: the owner was never told). */
export async function releaseReportOriginLegacyBell({ crowHome, warn } = {}) {
  return updateReportsPublicOriginLegacy({ crowHome, warn }, () => ({ bellAt: null }));
}

/** Test seam: forget every warning (origin files and the legacy marker alike). */
export function resetReportsLinkFileSeams() {
  warned.clear();
}
