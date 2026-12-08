/**
 * Box files, phase 1: the one file that holds the owner's Box credential.
 *
 * `<CROW_HOME>/secrets/box-files.json` carries the client id and secret the owner pasted into the
 * setup page plus the access and refresh tokens Box issued. It is NEVER in `crow.db`, never on the
 * page, never in a log line and never in an error: `crow.db` is bot-writable, and this file is the
 * whole authority to read the owner's Box account.
 *
 * The READER is `servers/shared/bot-storage-key.js`'s shape, for the same reasons: the secrets
 * DIRECTORY must be a real (not symlinked) directory this user owns at mode 0700, and the file must
 * be a regular file this user owns with no group/other bits, reached without a symlink, and small.
 * One lstat of the directory, one O_NOFOLLOW open of the file, and every check made on the
 * DESCRIPTOR that was opened — the file judged is the file read. A refusal is never repaired here:
 * a credential another principal could read or swap is not a credential, and "someone already
 * loosened it" is exactly what must not pass silently.
 *
 * ONE WRITER. `writeBoxFilesSecrets` takes the cross-process file lock
 * (`servers/shared/secrets-file-lock.js`) with this file's own lock options (`boxFilesLockOptions`: a
 * stale age longer than a token refresh POST and a wait at least that long), builds the canonical
 * document from the fields it knows, writes it to a 0600 temp file, fsyncs, renames over the old name
 * and fsyncs the directory. The unlocked half is exported for the callers that already hold the lock —
 * the token refresh, the write retry, the app save and the SIGN-IN in `./client.js`, which must read,
 * POST and write under one lock or two gateway processes could each rotate the same refresh token.
 * `deleteBoxFilesSecrets`/`deleteBoxFilesSecretsUnlocked` are the same pair for disconnect. Both
 * locked halves accept the same options and use these defaults when they are not given.
 *
 * TWO OPTIONAL MARKERS ride in the document, and are written only when they mean something (so a
 * credential from before them keeps its exact shape):
 *   - `refreshed_at` — the ISO time Box last issued a pair, so a restart knows whether the grant is
 *     older than a week and must be renewed at once (the keep-alive's daily check in ./client.js);
 *   - `needs_reconnect` — TRUE once Crow has reason to believe the grant is spent (Box said
 *     `invalid_grant`/401, or a refresh was sent and never answered). It is what stops a restarted
 *     gateway from spending the same dead token again; a sign-in clears it.
 */
import {
  chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";

/** The file's name inside `<CROW_HOME>/secrets`. */
export const BOX_FILES_SECRETS_FILE = "box-files.json";
/** A credential file is a few hundred bytes; anything this large is not one. */
export const BOX_FILES_SECRETS_MAX_BYTES = 64 * 1024;
/**
 * The slowest thing that holds this file's lock: the token refresh POST (whose timeout
 * `./client.js` uses by default). The lock's stale age is measured from it.
 */
export const BOX_FILES_LOCK_TIMEOUT_MS = 60 * 1000;
/** Slack added to that patience when the lock picks its stale age. */
export const BOX_FILES_LOCK_SLACK_MS = 60 * 1000;

/**
 * The stale age this file's lock uses. It is measured from the slowest thing a holder does — the
 * refresh POST — because a lock judged stale while a POST is in flight would let a second gateway
 * process read the same refresh token and spend it too. Always LONGER than the timeout
 * (`tests/box-files-refresh.test.js` pins the relation).
 *
 * @param {number} [timeoutMs] the refresh POST's timeout
 * @returns {number}
 */
export function boxFilesLockStaleMs(timeoutMs = BOX_FILES_LOCK_TIMEOUT_MS) {
  const t = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : BOX_FILES_LOCK_TIMEOUT_MS;
  return t + BOX_FILES_LOCK_SLACK_MS;
}

/**
 * The options EVERY lock of this file is taken with: a stale age longer than a rotation may take,
 * and a wait at least that long, so a waiter outlasts a whole in-flight rotation instead of timing
 * out (or breaking a lock that is still doing the work).
 *
 * @param {number} [timeoutMs] the refresh POST's timeout
 * @returns {{staleMs: number, waitMs: number}}
 */
export function boxFilesLockOptions(timeoutMs = BOX_FILES_LOCK_TIMEOUT_MS) {
  const staleMs = boxFilesLockStaleMs(timeoutMs);
  return { staleMs, waitMs: staleMs };
}

/**
 * A caller's own options over this file's defaults: it may lower the WAIT, never the AGE. A stale age
 * below the file's own would let a lock held across a refresh POST be judged abandoned mid-rotation,
 * and a second gateway process would then read the same refresh token and spend it too — so a
 * caller's `staleMs` is clamped UP to the computed age. A missing or unusable option keeps the
 * default, never `undefined` (which the lock would take as its own short default).
 */
function lockOptionsWithDefaults(lockOptions) {
  const defaults = boxFilesLockOptions();
  const given = lockOptions && typeof lockOptions === "object" ? lockOptions : {};
  const out = { ...defaults, ...given };
  const staleMs = Number(given.staleMs);
  if (!Number.isFinite(staleMs) || staleMs < defaults.staleMs) out.staleMs = defaults.staleMs;
  const waitMs = Number(given.waitMs);
  if (!Number.isFinite(waitMs) || waitMs <= 0) out.waitMs = defaults.waitMs;
  return out;
}
/** The reason the reader reports when there is simply no file (a normal, disconnected state). */
export const BOX_FILES_SECRETS_MISSING = "missing";
/** The reason for a valid file that has an app but no tokens yet (the app was saved, no sign-in yet). */
export const BOX_FILES_NOT_CONNECTED = "not_connected";
const DOC_VERSION = 1;

/** `<CROW_HOME>/secrets/box-files.json`. */
export function boxFilesSecretsPath(crowHome) {
  return join(String(crowHome), "secrets", BOX_FILES_SECRETS_FILE);
}

const homeOf = (crowHome) => (typeof crowHome === "function" ? crowHome() : crowHome);

/** True for a file this user alone can read (no group/other bits), of the owner-only rule above. */
function ownerOnly(st) {
  if (typeof st.isFile !== "function" || !st.isFile()) return false;
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return false;
  return (Number(st.mode) & 0o077) === 0;
}

/**
 * The secrets directory, or WHY it will not be used: a real directory (a symlink is refused, so
 * the file it holds cannot be moved elsewhere without notice), this user's, mode 0700 exactly.
 * Never created, never repaired by the reader.
 * @returns {{dir: string, reason: null} | {dir: null, reason: string}}
 */
function trustedSecretsDir(home) {
  const dir = dirname(boxFilesSecretsPath(home));
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { dir: null, reason: BOX_FILES_SECRETS_MISSING };
    return { dir: null, reason: `its secrets directory cannot be examined (${(err && err.code) || "read error"})` };
  }
  if (st.isSymbolicLink && st.isSymbolicLink()) return { dir: null, reason: "its secrets directory is a symbolic link" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { dir: null, reason: "its secrets directory is not a directory" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
    return { dir: null, reason: "its secrets directory is not owned by this user" };
  }
  const mode = Number(st.mode) & 0o777;
  if (mode !== 0o700) return { dir: null, reason: `its secrets directory is not owner-only (mode ${mode.toString(8)})` };
  return { dir, reason: null };
}

/** The file's bytes, through ONE opened descriptor (see the module header). */
function readFileBytes(path) {
  let fd;
  try {
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if (err && err.code === "ENOENT") return { raw: null, reason: BOX_FILES_SECRETS_MISSING };
      if (err && err.code === "ELOOP") return { raw: null, reason: "it is a symbolic link" };
      return { raw: null, reason: `it cannot be opened (${(err && err.code) || "read error"})` };
    }
    let st;
    try {
      st = fstatSync(fd);
    } catch (err) {
      return { raw: null, reason: `it cannot be examined (${(err && err.code) || "read error"})` };
    }
    if (!st.isFile()) return { raw: null, reason: "it is not a regular file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
      return { raw: null, reason: "it is not owned by this user" };
    }
    if (!ownerOnly(st)) return { raw: null, reason: `it is readable by other users (mode ${(Number(st.mode) & 0o777).toString(8)})` };
    if (Number(st.size) > BOX_FILES_SECRETS_MAX_BYTES) return { raw: null, reason: `it is too large (${Number(st.size)} bytes)` };
    if (Number(st.size) === 0) return { raw: null, reason: "it is empty" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off === 0) return { raw: null, reason: "it is empty" };
    return { raw: buf.subarray(0, off).toString("utf8"), reason: null };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

const text = (value) => (typeof value === "string" ? value.trim() : "");

/** A parsed document as this module's own shape, or a reason it is not one. */
function toSecrets(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { secrets: null, reason: "it is not a JSON object" };
  const clientId = text(parsed.client_id);
  if (!clientId) return { secrets: null, reason: "it has no client_id" };
  const clientSecret = text(parsed.client_secret);
  if (!clientSecret) return { secrets: null, reason: "it has no client_secret" };
  const optionalText = (key) => {
    if (parsed[key] === undefined || parsed[key] === null) return null;
    return typeof parsed[key] === "string" && parsed[key] !== "" ? parsed[key] : null;
  };
  const expiresAt = parsed.expires_at === undefined || parsed.expires_at === null ? null : Number(parsed.expires_at);
  if (expiresAt !== null && !Number.isFinite(expiresAt)) return { secrets: null, reason: "its expires_at is not a number" };
  let refreshedAt = null;
  if (parsed.refreshed_at !== undefined && parsed.refreshed_at !== null) {
    const at = typeof parsed.refreshed_at === "string" ? Date.parse(parsed.refreshed_at) : NaN;
    if (!Number.isFinite(at)) return { secrets: null, reason: "its refreshed_at is not a timestamp" };
    refreshedAt = new Date(at).toISOString();
  }
  let account = null;
  if (parsed.account !== undefined && parsed.account !== null) {
    if (typeof parsed.account !== "object" || Array.isArray(parsed.account)) return { secrets: null, reason: "its account is not an object" };
    account = { id: text(parsed.account.id) || null, name: text(parsed.account.name) || null };
    if (!account.name && !account.id) account = null;
  }
  const secrets = {
    clientId,
    clientSecret,
    accessToken: optionalText("access_token"),
    refreshToken: optionalText("refresh_token"),
    expiresAt,
    account,
  };
  // The two optional markers keep the shape of a credential that does not carry them: an absent
  // marker is not a field with a null value.
  if (refreshedAt !== null) secrets.refreshedAt = refreshedAt;
  if (parsed.needs_reconnect === true) secrets.needsReconnect = true;
  return { secrets, reason: null };
}

/**
 * This instance's Box credential, or WHY there is none.
 *
 * @param {{crowHome?: string|(() => string)}} [opts]
 * @returns {{connected: boolean, secrets: object|null, reason: string|null}}
 *   `connected` is true only when a token pair is on disk; a saved app with no sign-in is
 *   `{connected:false, reason:"not_connected"}` and still reports the client id and secret (the
 *   page needs to know the app was saved). Every refusal answers `secrets: null`.
 */
export function readBoxFilesSecrets({ crowHome } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { connected: false, secrets: null, reason: "no Crow home was resolved" };
  const dir = trustedSecretsDir(home);
  if (!dir.dir) return { connected: false, secrets: null, reason: dir.reason };
  const file = readFileBytes(boxFilesSecretsPath(home));
  if (file.raw === null) return { connected: false, secrets: null, reason: file.reason };
  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    return { connected: false, secrets: null, reason: "it is not valid JSON" };
  }
  const { secrets, reason } = toSecrets(parsed);
  if (!secrets) return { connected: false, secrets: null, reason };
  const connected = Boolean(secrets.accessToken && secrets.refreshToken);
  return { connected, secrets, reason: connected ? null : BOX_FILES_NOT_CONNECTED };
}

/**
 * The canonical document for a credential. Refuses (a TypeError, so nothing is written) a document
 * with no client id or secret: a half credential is never stored.
 */
export function canonicalBoxFilesDocument(secrets) {
  if (!secrets || typeof secrets !== "object") throw new TypeError("box-files: a credential document is required");
  const clientId = text(secrets.clientId);
  if (!clientId) throw new TypeError("box-files: clientId is required");
  const clientSecret = text(secrets.clientSecret);
  if (!clientSecret) throw new TypeError("box-files: clientSecret is required");
  const optionalText = (value) => (typeof value === "string" && value !== "" ? value : null);
  const expiresAt = secrets.expiresAt === undefined || secrets.expiresAt === null ? null : Number(secrets.expiresAt);
  if (expiresAt !== null && !Number.isFinite(expiresAt)) throw new TypeError("box-files: expiresAt must be a number");
  let account = null;
  if (secrets.account && typeof secrets.account === "object") {
    const id = optionalText(secrets.account.id);
    const name = optionalText(secrets.account.name);
    account = id || name ? { id, name } : null;
  }
  let refreshedAt = null;
  if (secrets.refreshedAt !== undefined && secrets.refreshedAt !== null) {
    const at = typeof secrets.refreshedAt === "string" ? Date.parse(secrets.refreshedAt) : NaN;
    if (!Number.isFinite(at)) throw new TypeError("box-files: refreshedAt must be a timestamp");
    refreshedAt = new Date(at).toISOString();
  }
  const doc = {
    version: DOC_VERSION,
    client_id: clientId,
    client_secret: clientSecret,
    access_token: optionalText(secrets.accessToken),
    refresh_token: optionalText(secrets.refreshToken),
    expires_at: expiresAt,
    account,
  };
  if (refreshedAt !== null) doc.refreshed_at = refreshedAt;
  if (secrets.needsReconnect === true) doc.needs_reconnect = true;
  return doc;
}

/** Make `<home>/secrets` exist at 0700, or refuse a directory it cannot be trusted to be. */
function ensureSecretsDirForWrite(dir) {
  let st = null;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (st) {
    if (st.isSymbolicLink()) throw new Error("the secrets directory is a symbolic link");
    if (!st.isDirectory()) throw new Error("the secrets directory is not a directory");
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) {
      throw new Error("the secrets directory is not owned by this user");
    }
    const mode = Number(st.mode) & 0o777;
    // Tightening our own directory is fine; loosening is never done, and a foreign one is refused.
    if (mode !== 0o700) {
      try { chmodSync(dir, 0o700); } catch { throw new Error(`the secrets directory is not owner-only (mode ${mode.toString(8)})`); }
    }
    return;
  }
  mkdirSync(dir, { recursive: false, mode: 0o700 });
}

/**
 * Write the whole credential, atomically, WITHOUT taking the cross-process lock. Only for a caller
 * that already holds it (the token refresh in ./client.js): `writeBoxFilesSecrets` is the writer
 * every other caller uses.
 */
export function writeBoxFilesSecretsUnlocked({ crowHome, secrets } = {}) {
  return Promise.resolve().then(() => {
    const home = homeOf(crowHome);
    if (typeof home !== "string" || home === "") throw new Error("box-files: no Crow home was resolved");
    const doc = canonicalBoxFilesDocument(secrets);
    const body = `${JSON.stringify(doc, null, 2)}\n`;
    const path = boxFilesSecretsPath(home);
    const dir = dirname(path);
    ensureSecretsDirForWrite(dir);
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let fd;
    try {
      fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, body);
        fsyncSync(fd);
        fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* already gone */ }
      throw err;
    }
    // The rename is durable only once its directory is.
    try {
      const dfd = openSync(dir, fsConstants.O_RDONLY);
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* best effort: the file itself was fsynced */ }
  });
}

/**
 * Make this instance's secrets directory exist (0700, ours) BEFORE a lock beside the credential file
 * is taken: the lock lives beside the file, so it cannot be created in a directory that is not there
 * (a first sign-in is exactly that case). Refuses a directory it cannot be trusted to be.
 */
export function ensureBoxFilesSecretsDir({ crowHome } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") throw new Error("box-files: no Crow home was resolved");
  ensureSecretsDirForWrite(dirname(boxFilesSecretsPath(home)));
}

/**
 * THE writer: the whole credential, atomically, under the cross-process lock — taken with this
 * file's own options unless the caller passes better ones (`boxFilesLockOptions`).
 * @param {{crowHome?: string|(() => string), secrets: object}} args
 * @param {{staleMs?: number, waitMs?: number}} [lockOptions]
 * @returns {Promise<void>}
 */
export function writeBoxFilesSecrets({ crowHome, secrets } = {}, lockOptions = {}) {
  return Promise.resolve().then(() => {
    const home = homeOf(crowHome);
    if (typeof home !== "string" || home === "") throw new Error("box-files: no Crow home was resolved");
    // Validate BEFORE the lock, so a bad document never touches the filesystem at all.
    canonicalBoxFilesDocument(secrets);
    const path = boxFilesSecretsPath(home);
    // The lock lives beside the file, so its directory has to exist first.
    ensureSecretsDirForWrite(dirname(path));
    return withSecretsFileLock(path, () => writeBoxFilesSecretsUnlocked({ crowHome: home, secrets }), lockOptionsWithDefaults(lockOptions));
  });
}

/**
 * Remove the credential WITHOUT taking the cross-process lock — only for a caller that already
 * holds it (`client.disconnect`, which must take its snapshot, bump its epoch and unlink under one
 * lock; taking the lock twice in one process would deadlock on this module's own lock chain).
 * Answers whether a file was actually removed.
 * @returns {Promise<boolean>}
 */
export function deleteBoxFilesSecretsUnlocked({ crowHome } = {}) {
  return Promise.resolve().then(() => {
    const home = homeOf(crowHome);
    if (typeof home !== "string" || home === "") return false;
    try {
      unlinkSync(boxFilesSecretsPath(home));
      return true;
    } catch (err) {
      if (err && err.code === "ENOENT") return false;
      throw err;
    }
  });
}

/**
 * Remove the credential (disconnect). Under the same lock, taken with the same options, so a
 * concurrent refresh cannot write the file back a moment later. Answers whether a file was
 * actually removed.
 * @param {{crowHome?: string|(() => string)}} [args]
 * @param {{staleMs?: number, waitMs?: number}} [lockOptions]
 * @returns {Promise<boolean>}
 */
export function deleteBoxFilesSecrets({ crowHome } = {}, lockOptions = {}) {
  return Promise.resolve().then(() => {
    const home = homeOf(crowHome);
    if (typeof home !== "string" || home === "") return false;
    const path = boxFilesSecretsPath(home);
    return withSecretsFileLock(path, () => deleteBoxFilesSecretsUnlocked({ crowHome: home }), lockOptionsWithDefaults(lockOptions));
  });
}