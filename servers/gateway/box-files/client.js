/**
 * Box files, phase 1: the Box client — token refresh, `boxFetch`, the write-retry and the weekly
 * keep-alive. Everything network-facing about the owner's Box account goes through here.
 *
 * The one fact that shapes this file: Box ROTATES the refresh token on every refresh. The old one
 * stops working the moment Box answers, so the WHOLE response has to be written back or the next
 * refresh fails and the owner has to sign in again. Hence:
 *
 *   - ONE writer. A refresh runs under the cross-process file lock
 *     (`servers/shared/secrets-file-lock.js`) and, inside it, re-reads the file, POSTs, and writes
 *     the whole document back atomically (`writeBoxFilesSecretsUnlocked`). Two gateway processes on
 *     one home therefore never rotate the same refresh token.
 *   - Concurrent callers join ONE in-flight refresh (`refreshNow`), so a burst of tool calls is one
 *     POST and one rotation.
 *   - A write that fails AFTER Box rotated is not a lost sign-in: the new pair is kept IN MEMORY and
 *     used, the write is retried every minute on an unref'd timer, and the owner is told ONCE.
 *   - A refresh POST is never cut short, and "sent but no answer" means the owner must reconnect —
 *     never a retry with the token Box already replaced.
 *   - A 401 on a call refreshes once and retries once.
 *   - Box's own error body is dropped: every message this module produces is fixed text, so a token
 *     can never reach a log line, an error or a tool result through a quoted response.
 *
 * Round 3 (the security review) added the rules that keep a long-lived grant honest:
 *
 *   - The file remembers WHEN Box last issued a pair (`refreshed_at`). A daily, unref'd check — run
 *     once right after boot too — renews a grant that is more than a week old, so a gateway that was
 *     down for a fortnight does not leave the refresh token to age out at Box.
 *   - A generation counter guards every WRITE: a refresh, a sign-in and a disconnect each bump it,
 *     and a write that was computed under an older generation is DISCARDED. A retry therefore never
 *     lands a stale pair over a newer one, and never recreates the file after a disconnect.
 *   - The app's client id/secret are saved by this client, read-modify-write INSIDE the lock, so a
 *     rotation that lands while the owner is pasting an app is kept.
 *   - Disconnect waits for a live refresh, snapshots the grant INSIDE the lock right before the
 *     delete, and revokes the refresh token Box currently honours. It answers `{deleted, revoked}`,
 *     and a delete that throws (or a lock that cannot be taken) is `deleted: false` with NO revoke:
 *     the file still holds the grant, so the page must not say "Disconnected".
 *   - Only a SPENT grant latches `needs_reconnect` (Box `invalid_grant`/401, or a refresh sent with
 *     no answer — a connection RESET counts here, because it can arrive after Box received the POST
 *     and rotated). 429/5xx is a fixed `refresh_failed` and latches nothing, and so is a request that
 *     never got past the connection phase (a name that does not resolve, a refused/unreachable
 *     network, a TLS HANDSHAKE that failed): nothing was sent, so nothing is spent. A failure that
 *     does not say where it happened latches (fail safe). The latch is written into the file, so a
 *     restart does not spend the dead token again; a sign-in clears it.
 *   - A forced (401) refresh first ADOPTS a newer pair the file holds, spending no rotation.
 *   - The lock's stale age outlives the refresh POST's timeout (`boxFilesLockStaleMs`): the lock is
 *     held across that POST, and a lock judged stale mid-POST would let a second process rotate the
 *     same token.
 *
 * Round 4 (the re-review follow-ups) tightened three things:
 *
 *   - EVERY lock on the credential file — the refresh, the write retry, the app save, the SIGN-IN and
 *     the disconnect — is taken with `boxFilesLockOptions` (`./secrets.js`): the long stale age AND a
 *     wait at least as long, so a waiter outlasts a whole rotation. The sign-in writes INSIDE that
 *     lock with the unlocked writer and bumps the generation BEFORE the bytes land, so a retry that
 *     was queued behind it can never put the older grant back.
 *   - An app save takes the pair from the FILE read inside its lock. This process's memory is used
 *     only while a write of its OWN is still pending (it is newer than the file then); a pair that
 *     memory merely remembers is never written over a pair another gateway saved. A DIFFERENT app id
 *     bumps the generation (the old grant is gone), and a refresh that finds no refresh token inside
 *     the lock answers `not_connected` without a POST — never a form carrying the string "null".
 *   - The rotating pair is masked in THIS PROCESS'S display mask only, under the Box OWNER,
 *     replacing the pair it replaced (`recordDisplaySecretValues`): a hash per rotation in the
 *     on-disk service list would grow without bound and keep holding tokens Box has retired, and an
 *     owner's set is never touched by a keychain re-prime. The app's client secret still goes to
 *     the instance's on-disk list, because that value stays — and to the same owner's display set.
 *
 * Injectable by design: `fetchImpl`, the endpoints, the clock, the timers, the bell, the file
 * seams, the masking recorder and the lock. The tests drive a fake Box with no network and no real
 * timer.
 */
import { lstatSync } from "node:fs";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { recordDisplaySecretValues, recordServiceSecretValues } from "../../shared/secret-values.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { t } from "../dashboard/shared/i18n.js";
import {
  BOX_FILES_LOCK_SLACK_MS,
  BOX_FILES_LOCK_TIMEOUT_MS,
  boxFilesLockOptions,
  boxFilesLockStaleMs,
  boxFilesSecretsPath,
  deleteBoxFilesSecretsUnlocked,
  ensureBoxFilesSecretsDir,
  readBoxFilesSecrets,
  writeBoxFilesSecretsUnlocked,
} from "./secrets.js";

/** Box's own public endpoints. Tests inject their own through the same keys. */
export const BOX_ENDPOINTS = Object.freeze({
  apiBaseUrl: "https://api.box.com/2.0",
  tokenUrl: "https://api.box.com/oauth2/token",
  authorizeUrl: "https://account.box.com/api/oauth2/authorize",
  revokeUrl: "https://api.box.com/oauth2/revoke",
});

/** Refresh an access token a minute before Box would refuse it. */
export const BOX_EXPIRY_SKEW_MS = 60 * 1000;
/** How long a refresh POST is given before it counts as "sent but no answer". */
export const BOX_REFRESH_TIMEOUT_MS = BOX_FILES_LOCK_TIMEOUT_MS;
/** A read of the Box API (a folder listing, a search, a download) gets the same patience. */
export const BOX_REQUEST_TIMEOUT_MS = 60 * 1000;
/** A failed write is retried this often until it lands. */
export const BOX_WRITE_RETRY_MS = 60 * 1000;
/** The quiet keep-alive: an unused refresh token expires at Box after 60 days. */
export const BOX_KEEPALIVE_MS = 7 * 24 * 60 * 60 * 1000;
/** How often the stored `refreshed_at` is looked at (a cheap file read; a refresh only when stale). */
export const BOX_KEEPALIVE_CHECK_MS = 24 * 60 * 60 * 1000;
/** Slack added to the refresh POST's timeout when this client picks its file lock's stale age. */
export const BOX_LOCK_STALE_SLACK_MS = BOX_FILES_LOCK_SLACK_MS;
/** The owner hears about a given problem at most once a day. */
export const BOX_BELL_REPEAT_MS = 24 * 60 * 60 * 1000;

/**
 * The stale age this client's credential-file lock uses. It lives in `./secrets.js` (the file's own
 * module, which takes the same options for its locked writer and deleter) and is re-exported here:
 * it is measured from the slowest thing a holder does — the refresh POST — because a lock judged
 * stale while a POST is in flight would let a second gateway process read the same refresh token and
 * spend it too. Always LONGER than the timeout (`tests/box-files-refresh.test.js` pins the relation).
 */
export { boxFilesLockStaleMs };

/**
 * The two notices this client can raise, as i18n keys (`boxFiles.bell.*`, EN + ES).
 *
 * A notification row holds ONE string, so the language is decided when the notice is CREATED
 * (`boxBellCopy`), from the owner's own setting — see `ownerLanguage` in `../../shared/notifications.js`.
 * The group keys are the ones these notices have always carried.
 */
export const BOX_BELL_COPY = Object.freeze({
  needs_reconnect: {
    titleKey: "boxFiles.bell.needsReconnectTitle",
    bodyKey: "boxFiles.bell.needsReconnectBody",
    groupKey: "box-files:needs-reconnect",
  },
  save_failed: {
    titleKey: "boxFiles.bell.saveFailedTitle",
    bodyKey: "boxFiles.bell.saveFailedBody",
    groupKey: "box-files:save-failed",
  },
});

/**
 * The approved words of one notice, in `lang` (`es` or else `en`), or null for an unknown kind.
 * @param {"needs_reconnect"|"save_failed"} kind
 * @param {"en"|"es"} [lang]
 * @returns {{title: string, body: string} | null}
 */
export function boxBellCopy(kind, lang) {
  const entry = BOX_BELL_COPY[kind];
  if (!entry) return null;
  const l = lang === "es" ? "es" : "en";
  return { title: t(entry.titleKey, l), body: t(entry.bodyKey, l) };
}

/**
 * The owner every Box value belongs to in this process's display mask. OWNED, because the display set
 * is re-primed from the keychain on every secret submit / services save (`primeSecretValues`
 * replaces that set in full), and the Box pair and client secret must survive that: they are kept
 * in the Box owner's own set, which priming never touches (`recordDisplaySecretValues`). A rotation
 * replaces only the pair IT recorded.
 */
export const BOX_FILES_DISPLAY_OWNER = "box-files";

/** Every fixed message this module can produce. Never Box's text, never a value. */
export const BOX_ERROR_TEXT = Object.freeze({
  not_connected: "Box is not connected.",
  secrets_unreadable: "Crow cannot read its Box credential.",
  needs_reconnect: "Box needs to be reconnected.",
  refresh_failed: "Box did not renew the access.",
  request_failed: "Box did not answer.",
  file_too_large: "That file is too large to read.",
  not_found: "Crow could not find that in Box.",
  // Box for bots (phase 3): the scope refusals and the read cap. Fixed English, one sentence each, and
  // never anything Box said.
  no_folders: "The owner has not picked any Box folders for this bot.",
  out_of_scope: "That is outside the Box folders the owner picked for this bot.",
  trashed: "That item is in the Box trash.",
  shared_link: "Crow does not open Box shared links for a bot.",
  unverified: "Crow could not check this bot's Box folders, so it read nothing.",
  read_too_large: "That Box answer is too large for Crow to read.",
  caps_bot: "This bot already has 5 Box changes waiting for the owner's approval. Nothing was staged.",
  too_many_calls: "Crow is handling too many Box calls for this bot right now. Nothing was read.",
});

/** An error carrying one of the fixed codes above and never anything from the wire. */
export class BoxFilesError extends Error {
  constructor(code, message) {
    super(message || BOX_ERROR_TEXT[code] || "Box did something Crow cannot handle.");
    this.name = "BoxFilesError";
    this.code = code;
  }
}

const codeOf = (err) => (err && typeof err.code === "string" && err.code ? err.code : "error");

/**
 * The codes that mean a request never got past its CONNECTION phase: a name that does not resolve,
 * a network that refused or could not be reached. A failure like that cannot have reached Box, so
 * the refresh token is still good and nothing may be latched.
 *
 * `ECONNRESET` is deliberately NOT here, by the brief's choice: a reset can arrive AFTER Box received
 * the POST and rotated the refresh token, and from this side a reset after the request was delivered
 * is indistinguishable from "sent, no answer". The safe reading is that the grant may be spent, so a
 * reset latches `needs_reconnect` like any other answer-less failure.
 */
const CONNECT_PHASE_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH",
  // undici's own connect timeout: the socket was never established, so no byte was sent.
  "UND_ERR_CONNECT_TIMEOUT",
]);
/**
 * TLS HANDSHAKE failures only: Node's own handshake codes, and OpenSSL's certificate-verification
 * ones. The bare `ERR_TLS_` prefix is NOT a rule here — it also covers `ERR_TLS_RENEGOTIATION_DISABLED`,
 * which is refused on a LIVE connection (after the request may have been delivered), so that one
 * latches like any other post-connect failure.
 */
const CONNECT_PHASE_CODES_EXPLICIT = new Set(["ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT"]);
const CONNECT_PHASE_CODE_PREFIXES = Object.freeze(["CERT_", "UNABLE_TO_", "DEPTH_ZERO", "SELF_SIGNED"]);

/**
 * Every string code an error carries, its `cause` chain and a multi-address `AggregateError`
 * included (a dual-stack connect answers with one code per address).
 * @param {unknown} err
 * @param {string[]} [out]
 * @param {Set<object>} [seen]
 * @returns {string[]}
 */
function errorCodes(err, out = [], seen = new Set()) {
  if (!err || typeof err !== "object" || seen.has(err)) return out;
  seen.add(err);
  if (typeof err.code === "string" && err.code !== "") out.push(err.code);
  if (Array.isArray(err.errors)) for (const inner of err.errors) errorCodes(inner, out, seen);
  errorCodes(err.cause, out, seen);
  return out;
}

/**
 * Whether a failed refresh could NOT have reached Box: every code it carries is a connection-phase
 * one. A failure that carries no code at all — a deadline that fired, a transport that stopped
 * answering — may have been sent, so it is not one of these and the caller latches (fail safe).
 * @param {unknown} err
 * @returns {boolean}
 */
export function neverReachedBox(err) {
  const codes = errorCodes(err);
  if (codes.length === 0) return false;
  return codes.every((code) => CONNECT_PHASE_CODES.has(code)
    || CONNECT_PHASE_CODES_EXPLICIT.has(code)
    || CONNECT_PHASE_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)));
}

/** The process-wide client the gateway's routes, tools and keep-alive share. */
let shared = null;

/** The one client for this gateway process (created on first use). */
export function gatewayBoxFilesClient() {
  if (!shared) shared = createBoxFilesClient({ crowHome: () => resolveCrowHome() });
  return shared;
}

/** Tests only: forget the process-wide client. */
export function _resetGatewayBoxFilesClientForTest() {
  shared?.stopKeepAlive();
  shared = null;
}

/** Boot: start the quiet weekly refresh. Never throws (an unreadable home is just "not connected"). */
export function startBoxFilesKeepAlive() {
  try {
    gatewayBoxFilesClient().startKeepAlive();
    return true;
  } catch {
    return false;
  }
}

/**
 * The bell, through the notification helper. A notice that cannot be written never fails a call.
 *
 * The row's words are written in the OWNER'S LANGUAGE, read from the language setting exactly when the
 * notice is created (a row holds one string, so a later language change cannot re-word it).
 */
async function defaultNotify(kind, { log = console, lang = null } = {}) {
  if (!BOX_BELL_COPY[kind]) return;
  try {
    const { createDbClient } = await import("../../db.js");
    const { ownerLanguage, upsertGroupedNotification } = await import("../../shared/notifications.js");
    const db = createDbClient();
    try {
      const copy = boxBellCopy(kind, lang === null ? await ownerLanguage(db) : lang);
      await upsertGroupedNotification(db, {
        title: copy.title,
        body: copy.body,
        type: "attention",
        priority: "high",
        action_url: "/dashboard/box-files",
        groupKey: BOX_BELL_COPY[kind].groupKey,
        item: { kind },
      });
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  } catch (err) {
    log.warn(`[box-files] the owner notice could not be written (${codeOf(err)})`);
  }
}

const FORM_HEADERS = Object.freeze({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });

/** A Response's JSON body, or null. Never throws, and never keeps the text. */
async function jsonQuietly(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Build a Box client.
 *
 * @param {object} [deps]
 * @param {string|(() => string)} [deps.crowHome] this instance's home (the credential's directory)
 * @param {Function} [deps.fetchImpl] the transport (a fake Box in tests)
 * @param {object} [deps.endpoints] `BOX_ENDPOINTS`-shaped
 * @param {() => number} [deps.now] the clock
 * @param {Function} [deps.notify] `(kind) => Promise<void>`, the owner notices
 * @param {object} [deps.log] `{warn, error}` — never handed a value
 * @param {Function} [deps.readSecrets] `readBoxFilesSecrets`
 * @param {Function} [deps.writeSecretsUnlocked] the lock-held writer (`writeBoxFilesSecretsUnlocked`)
 * @param {Function} [deps.deleteSecretsUnlocked] the lock-held deleter (`deleteBoxFilesSecretsUnlocked`)
 * @param {Function} [deps.recordSecrets] the masking recorder for values that STAY — the app's client
 *   secret (`recordServiceSecretValues`, the instance's on-disk service list)
 * @param {Function} [deps.recordDisplaySecrets] the masking recorder for the ROTATING pair
 *   (`recordDisplaySecretValues`, this process's display mask only, replacing the pair it replaces)
 * @param {Function} [deps.withLock] the cross-process file lock (`withSecretsFileLock`)
 * @param {Function} [deps.setTimer] / [deps.clearTimer] timer seams
 * @param {number} [deps.checkMs] how often the daily keep-alive check runs
 */
export function createBoxFilesClient(deps = {}) {
  const home = () => (typeof deps.crowHome === "function" ? deps.crowHome() : deps.crowHome) || resolveCrowHome();
  const fetchImpl = typeof deps.fetchImpl === "function" ? deps.fetchImpl : globalThis.fetch;
  const endpoints = { ...BOX_ENDPOINTS, ...(deps.endpoints || {}) };
  const now = typeof deps.now === "function" ? deps.now : Date.now;
  const log = deps.log || console;
  const notify = typeof deps.notify === "function" ? deps.notify : (kind) => defaultNotify(kind, { log });
  const readSecrets = typeof deps.readSecrets === "function" ? deps.readSecrets : readBoxFilesSecrets;
  const writeSecretsUnlocked = typeof deps.writeSecretsUnlocked === "function" ? deps.writeSecretsUnlocked : writeBoxFilesSecretsUnlocked;
  const deleteSecretsUnlocked = typeof deps.deleteSecretsUnlocked === "function" ? deps.deleteSecretsUnlocked : deleteBoxFilesSecretsUnlocked;
  const withLock = typeof deps.withLock === "function" ? deps.withLock : withSecretsFileLock;
  // The recorder the Box setup ROUTES use for the client secret (servers/gateway/routes/box-files.js),
  // bound to THIS instance's home. Only a value that STAYS goes here: the rotating pair never does.
  const recordSecrets = typeof deps.recordSecrets === "function"
    ? deps.recordSecrets
    : (values) => {
      const h = home();
      return recordServiceSecretValues(values, typeof h === "string" && h !== "" ? { ...process.env, CROW_HOME: h } : process.env);
    };
  // The rotating pair's recorder: this process's display mask, in memory, under the Box OWNER,
  // replacing the pair it replaced. A hash per rotation in the on-disk service list would grow
  // without bound (and keep masked tokens Box has already retired); a file is not where a value that
  // turns over belongs. The owner matters: `primeSecretValues` (every secret submit / services save)
  // replaces the keychain set in full and never touches an owner's set.
  const recordDisplaySecrets = typeof deps.recordDisplaySecrets === "function" ? deps.recordDisplaySecrets : recordDisplaySecretValues;
  const setTimer = typeof deps.setTimer === "function" ? deps.setTimer : setTimeout;
  const clearTimer = typeof deps.clearTimer === "function" ? deps.clearTimer : clearTimeout;
  const refreshTimeoutMs = Number(deps.refreshTimeoutMs) > 0 ? Number(deps.refreshTimeoutMs) : BOX_REFRESH_TIMEOUT_MS;
  const requestTimeoutMs = Number(deps.requestTimeoutMs) > 0 ? Number(deps.requestTimeoutMs) : BOX_REQUEST_TIMEOUT_MS;
  const retryMs = Number(deps.retryMs) > 0 ? Number(deps.retryMs) : BOX_WRITE_RETRY_MS;
  const keepAliveMs = Number(deps.keepAliveMs) > 0 ? Number(deps.keepAliveMs) : BOX_KEEPALIVE_MS;
  const checkMs = Number(deps.checkMs) > 0 ? Number(deps.checkMs) : BOX_KEEPALIVE_CHECK_MS;
  const bellRepeatMs = Number(deps.bellRepeatMs) > 0 ? Number(deps.bellRepeatMs) : BOX_BELL_REPEAT_MS;
  const expirySkewMs = Number.isFinite(Number(deps.expirySkewMs)) ? Number(deps.expirySkewMs) : BOX_EXPIRY_SKEW_MS;
  // EVERY lock on the credential file is held with these: the lock is held ACROSS the refresh POST,
  // so its stale age outlives that POST's timeout, and a waiter waits at least as long.
  const lockOptions = Object.freeze(boxFilesLockOptions(refreshTimeoutMs));

  /** The newest pair this process knows, which is newer than the file when a write is pending. */
  let mem = null;
  /** A pair Box issued that the file does not hold yet. Retried until it lands (or goes stale). */
  let pendingWrite = null;
  /** The generation `pendingWrite` was issued under; a newer one makes it stale. */
  let pendingGeneration = 0;
  /**
   * Bumped by everything that REPLACES the pair (a refresh, a sign-in, a disconnect). A write — or a
   * refresh result — computed under an older generation is discarded instead of written.
   */
  let generation = 0;
  let needsReconnect = false;
  let inFlight = null;
  let retryTimer = null;
  let keepAliveTimer = null;
  let dailyCheckTimer = null;
  /** The boot check runs once per client: `startKeepAlive` is also called again by the weekly tick. */
  let bootChecked = false;
  /** The pair on disk is registered with the masking recorder once, the first time it is used. */
  let loadedMasked = false;
  /** The rotating pair this process has asked the display mask to hold (what the next one replaces). */
  let maskedPair = [];
  /** The last time each notice was rung (this process), by kind. */
  const bellAt = new Map();

  /* ------------------------------------------------------------------ files */

  function load() {
    let read;
    try {
      read = readSecrets({ crowHome: home() });
    } catch (err) {
      return { connected: false, secrets: null, reason: `it could not be read (${codeOf(err)})` };
    }
    // A latch another run of this gateway wrote: never spend that token again on this box.
    if (read?.secrets?.needsReconnect === true) needsReconnect = true;
    return read;
  }

  /** The pair this process should use: what Box last issued here, else what is on disk. */
  function current() {
    if (mem && mem.accessToken) return mem;
    const read = load();
    if (!read.secrets || !read.secrets.accessToken) return null;
    if (!loadedMasked) {
      // The pair loaded from the file is registered BEFORE it can reach a log line or a tool result.
      loadedMasked = true;
      void maskPair([read.secrets.accessToken, read.secrets.refreshToken]);
    }
    return { ...read.secrets };
  }

  function expired(snapshot) {
    if (!snapshot || !snapshot.accessToken) return true;
    if (snapshot.expiresAt === null || snapshot.expiresAt === undefined) return true;
    return now() >= Number(snapshot.expiresAt) - expirySkewMs;
  }

  /* ------------------------------------------------------------------- bells */

  /** One notice per kind per day. Never throws. */
  async function ringBell(kind) {
    const last = bellAt.get(kind);
    if (last !== undefined && now() - last < bellRepeatMs) return false;
    bellAt.set(kind, now());
    try {
      await notify(kind);
    } catch (err) {
      log.warn(`[box-files] the "${kind}" notice failed (${codeOf(err)})`);
    }
    return true;
  }

  /** Mask a value that STAYS (the app's client secret): the instance's on-disk service list, and the
   * Box owner's display set (so a keychain re-prime never unmasks it either). */
  async function mask(values) {
    const list = (values || []).filter((value) => typeof value === "string" && value !== "");
    if (!list.length) return;
    if (recordSecrets) {
      try {
        await recordSecrets(list);
      } catch (err) {
        log.warn(`[box-files] a secret could not be registered for masking (${codeOf(err)})`);
      }
    }
    await recordDisplay(list);
  }

  /** Mask values in THIS process's display mask under the Box owner. Never accumulates per rotation:
   * `replace` names the values of the same owner's set whose turn is over. */
  async function recordDisplay(values, { replace = [] } = {}) {
    const list = (values || []).filter((value) => typeof value === "string" && value !== "");
    if (!list.length || !recordDisplaySecrets) return;
    try {
      await recordDisplaySecrets(list, { owner: BOX_FILES_DISPLAY_OWNER, replace });
    } catch (err) {
      log.warn(`[box-files] a secret could not be registered for masking (${codeOf(err)})`);
    }
  }

  /**
   * Mask the Box pair this process holds. The pair ROTATES at every refresh, so it goes to the
   * in-memory display mask and REPLACES the pair masked before it: nothing is written to a file per
   * rotation, and a pair Box has already replaced is not held any more.
   */
  async function maskPair(values) {
    const list = (values || []).filter((value) => typeof value === "string" && value !== "");
    if (!list.length) return;
    await recordDisplay(list, { replace: maskedPair });
    maskedPair = list;
  }

  /* ------------------------------------------------------------------- fetch */

  /** A promise that cannot outlive `ms` (the transport may ignore an abort signal). */
  function withDeadline(promise, ms, code) {
    if (!Number.isFinite(ms) || ms <= 0) return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => reject(new BoxFilesError(code)), ms);
      try { timer?.unref?.(); } catch { /* a test handle */ }
      promise.then(
        (value) => { try { clearTimer(timer); } catch { /* gone */ } resolve(value); },
        (err) => { try { clearTimer(timer); } catch { /* gone */ } reject(err); },
      );
    });
  }

  /** One request. Never reads or keeps a body; a transport failure is the caller's to classify. */
  function send(url, init, timeoutMs) {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const request = Promise.resolve().then(() => fetchImpl(url, { ...init, ...(signal ? { signal } : {}) }));
    return withDeadline(request, timeoutMs, "request_failed");
  }

  /* ----------------------------------------------------------------- refresh */

  /**
   * Refresh the access token: joined with any refresh already in flight, run under the file lock,
   * and written back whole.
   * @param {{force?: boolean}} [options] `force` for a 401 (Box refused a token we thought was good)
   * @returns {Promise<{clientId: string, clientSecret: string, accessToken: string, refreshToken: string, expiresAt: number|null, account: object|null}>}
   */
  function refreshNow(options = {}) {
    if (inFlight) return inFlight;
    inFlight = doRefresh(options).finally(() => { inFlight = null; });
    return inFlight;
  }

  async function doRefresh({ force = false } = {}) {
    // Once this process believes the grant is spent, NOTHING here may spend it again — not a tool
    // call, not a 401 retry (`force`), not the keep-alive. Only a sign-in clears the latch.
    if (needsReconnect) throw new BoxFilesError("needs_reconnect");
    const before = load();
    if (!before.secrets) {
      throw new BoxFilesError(before.reason === "missing" ? "not_connected" : "secrets_unreadable");
    }
    if (!before.secrets.refreshToken && !(mem && mem.refreshToken)) throw new BoxFilesError("not_connected");
    const path = boxFilesSecretsPath(home());
    const gen = generation;

    const issued = await withLock(path, async () => {
      // A disconnect (or a sign-in) landed while this refresh was queued: its grant is gone.
      if (generation !== gen) throw new BoxFilesError("not_connected");
      // Re-read INSIDE the lock: another process (or another request) may have rotated meanwhile.
      const read = load();
      const stored = read.secrets;
      if (!stored) throw new BoxFilesError(read.reason === "missing" ? "not_connected" : "secrets_unreadable");
      const mine = mem && mem.accessToken ? mem : { ...stored };
      // A pair on disk whose refresh token ours does not match is NEWER than what this process
      // holds (another gateway on this home rotated, or the owner signed in there): adopt it and
      // spend no rotation — on a forced (401) refresh too. The one exception is a write of our own
      // still waiting to land, which is newer than the file.
      const storedIsNewer = pendingWrite === null
        && Boolean(stored.accessToken) && Boolean(stored.refreshToken)
        && stored.refreshToken !== mine.refreshToken;
      const storedIsUsable = !force && Boolean(stored.accessToken)
        && stored.accessToken !== mine.accessToken && !expired(stored);
      if (storedIsNewer || storedIsUsable) {
        mem = { ...stored };
        await maskPair([mem.accessToken, mem.refreshToken]);
        return mem;
      }

      const refreshToken = mine.refreshToken || stored.refreshToken;
      // Nothing to renew. The file can be an app with no sign-in (another process saved one while
      // this refresh waited for the lock), and a form carrying the string "null" is a lie to Box,
      // not a renewal: answer as disconnected and spend no request.
      if (!refreshToken) throw new BoxFilesError("not_connected");
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: stored.clientId,
        client_secret: stored.clientSecret,
      });
      let response;
      try {
        response = await send(endpoints.tokenUrl, { method: "POST", headers: FORM_HEADERS, body: body.toString() }, refreshTimeoutMs);
      } catch (err) {
        // The one thing that matters here is whether the POST could have reached Box. A connection
        // that was never made (a name that does not resolve, a refused or unreachable network, a TLS
        // handshake that never completed) sent nothing, so the grant is untouched: a fixed
        // `refresh_failed`, no latch, nothing written, and the next call tries again.
        if (neverReachedBox(err)) {
          log.warn(`[box-files] Box could not be reached to renew the access (${codeOf(err)})`);
          throw new BoxFilesError("refresh_failed");
        }
        // Sent, but no answer (or the failure does not say where it happened): the refresh token may
        // already be spent at Box. Never retry the old one — and leave the latch in the file, so a
        // restart does not spend it either.
        needsReconnect = true;
        log.warn(`[box-files] the access could not be renewed (${codeOf(err)})`);
        await persistLatchUnlocked();
        await ringBell("needs_reconnect");
        throw new BoxFilesError("needs_reconnect");
      }
      if (!response || !response.ok) {
        const status = (response && response.status) || 0;
        // Only a SPENT grant latches. `invalid_grant` (400) and 401 mean the token Box holds is
        // gone; a 429 or a 5xx is Box having a bad moment, and the next call may just work.
        const answer = response ? await jsonQuietly(response) : null;
        const answerCode = answer && typeof answer.error === "string" ? answer.error : null;
        const spent = status === 401 || (status === 400 && (answerCode === null || answerCode === "invalid_grant"));
        log.warn(`[box-files] Box refused the renewal (status ${status})`);
        if (!spent) throw new BoxFilesError("refresh_failed");
        needsReconnect = true;
        await persistLatchUnlocked();
        await ringBell("needs_reconnect");
        throw new BoxFilesError("needs_reconnect");
      }
      const json = await jsonQuietly(response);
      const accessToken = typeof json?.access_token === "string" ? json.access_token : "";
      const nextRefresh = typeof json?.refresh_token === "string" && json.refresh_token ? json.refresh_token : refreshToken;
      if (!accessToken) {
        // A 200 with no pair is not a transient answer: the grant may be spent, so latch.
        needsReconnect = true;
        log.warn("[box-files] Box answered the renewal with no access token");
        await persistLatchUnlocked();
        await ringBell("needs_reconnect");
        throw new BoxFilesError("needs_reconnect");
      }
      // The owner disconnected (or signed in again) while Box was answering: the pair belongs to a
      // grant nobody holds any more, so it is DROPPED — never put in memory, never written.
      if (generation !== gen) throw new BoxFilesError("not_connected");
      const expiresIn = Number(json?.expires_in);
      const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : null;
      const next = {
        clientId: stored.clientId,
        clientSecret: stored.clientSecret,
        accessToken,
        refreshToken: nextRefresh,
        expiresAt,
        account: (mine.account && mine.account.name ? mine.account : null) || stored.account || null,
        refreshedAt: new Date(now()).toISOString(),
        needsReconnect: false,
      };
      generation += 1;
      needsReconnect = false;
      mem = next;
      await maskPair([accessToken, nextRefresh]);
      try {
        await writeSecretsUnlocked({ crowHome: home(), secrets: next });
        pendingWrite = null;
        clearRetryTimer();
      } catch (err) {
        // Box rotated and we could not save it: keep the pair, use it, retry, and say so ONCE.
        pendingWrite = next;
        pendingGeneration = generation;
        log.warn(`[box-files] the renewed access could not be saved (${codeOf(err)}); it is kept in memory`);
        scheduleRetry();
        await ringBell("save_failed");
      }
      return next;
    }, lockOptions);
    return issued;
  }

  /**
   * Write the `needs_reconnect` marker into the credential file. The caller HOLDS the file lock (a
   * second acquisition in this process would wait on its own lock chain forever). The pair is left
   * exactly as it is: the marker only means "do not spend this again". A marker that cannot be
   * written never turns a reconnect into a different error.
   */
  async function persistLatchUnlocked() {
    try {
      const read = load();
      if (!read.secrets || read.secrets.needsReconnect === true) return;
      await writeSecretsUnlocked({ crowHome: home(), secrets: { ...read.secrets, needsReconnect: true } });
    } catch (err) {
      log.warn(`[box-files] the reconnect marker could not be saved (${codeOf(err)})`);
    }
  }

  /* ------------------------------------------------------------- write retry */

  function clearRetryTimer() {
    if (retryTimer === null) return;
    try { clearTimer(retryTimer); } catch { /* gone */ }
    retryTimer = null;
  }

  function scheduleRetry() {
    if (retryTimer !== null) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      return retryPendingWrite().finally(() => { if (pendingWrite) scheduleRetry(); });
    }, retryMs);
    try { retryTimer?.unref?.(); } catch { /* a test handle */ }
  }

  /** Try to write the pair Box issued but we could not save. Answers whether it landed. */
  async function retryPendingWrite() {
    if (!pendingWrite) return false;
    const doc = pendingWrite;
    const gen = pendingGeneration;
    let wrote = false;
    try {
      await withLock(boxFilesSecretsPath(home()), async () => {
        // Re-read INSIDE the lock: a newer rotation, a sign-in or a disconnect may have landed while
        // this retry waited. The pair captured above is then STALE — writing it would undo the newer
        // one, or bring back a credential the owner deleted. Only this very doc, under this very
        // generation, may be written.
        if (pendingWrite !== doc || generation !== gen) return;
        const stored = load();
        // The file is gone (a disconnect) or now belongs to a DIFFERENT app registration: this pair
        // is not ours to write, and a deleted credential is never recreated.
        if (!stored.secrets || stored.secrets.clientId !== doc.clientId) return;
        // A latch that already reached the file is the newer statement about this grant: keep it.
        const merged = stored.secrets.needsReconnect === true ? { ...doc, needsReconnect: true } : doc;
        await writeSecretsUnlocked({ crowHome: home(), secrets: merged });
        wrote = true;
      }, lockOptions);
    } catch (err) {
      log.warn(`[box-files] the renewed access is still unsaved (${codeOf(err)})`);
      // Keep trying: a caller may have invoked this directly (the boot's first pass), not only the timer.
      if (retryTimer === null) scheduleRetry();
      return false;
    }
    if (wrote) {
      if (pendingWrite === doc) pendingWrite = null;
      clearRetryTimer();
      return true;
    }
    // Superseded: a newer pending pair (if any) keeps its own retry; otherwise nothing is pending.
    if (!pendingWrite) clearRetryTimer();
    else if (retryTimer === null) scheduleRetry();
    return false;
  }

  /* ------------------------------------------------------------------ tokens */

  /** A usable access token, refreshing when it is missing or near expiry. */
  async function accessToken() {
    if (needsReconnect) throw new BoxFilesError("needs_reconnect");
    const snapshot = current();
    if (snapshot && !expired(snapshot)) return snapshot.accessToken;
    if (!snapshot || !snapshot.refreshToken) throw new BoxFilesError("not_connected");
    const next = await refreshNow();
    return next.accessToken;
  }

  /** One Box API call, refreshing ONCE on a 401 and retrying ONCE. */
  async function boxFetch(path, init = {}) {
    const url = /^https?:\/\//i.test(String(path)) ? String(path) : `${endpoints.apiBaseUrl}${path}`;
    const token = await accessToken();
    const first = await send(url, withAuth(init, token), requestTimeoutMs);
    if (!first || first.status !== 401) return first;
    const next = await refreshNow({ force: true });
    return send(url, withAuth(init, next.accessToken), requestTimeoutMs);
  }

  function withAuth(init, token) {
    return { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } };
  }

  /* ------------------------------------------------------------------- sign-in */

  /** Trade an authorization code (plus the PKCE verifier) for a fresh pair. */
  async function exchangeCode({ code, verifier, redirectUri, clientId, clientSecret } = {}) {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: String(code || ""),
      client_id: String(clientId || ""),
      client_secret: String(clientSecret || ""),
      redirect_uri: String(redirectUri || ""),
      code_verifier: String(verifier || ""),
    });
    let response;
    try {
      response = await send(endpoints.tokenUrl, { method: "POST", headers: FORM_HEADERS, body: body.toString() }, refreshTimeoutMs);
    } catch (err) {
      log.warn(`[box-files] the sign-in could not reach Box (${codeOf(err)})`);
      throw new BoxFilesError("refresh_failed");
    }
    if (!response || !response.ok) {
      log.warn(`[box-files] Box refused the sign-in (status ${(response && response.status) || 0})`);
      throw new BoxFilesError("refresh_failed");
    }
    const json = await jsonQuietly(response);
    const accessToken = typeof json?.access_token === "string" ? json.access_token : "";
    const refreshToken = typeof json?.refresh_token === "string" ? json.refresh_token : "";
    if (!accessToken || !refreshToken) {
      log.warn("[box-files] Box answered the sign-in with no usable pair");
      throw new BoxFilesError("refresh_failed");
    }
    const expiresIn = Number(json?.expires_in);
    return {
      accessToken,
      refreshToken,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : null,
    };
  }

  /** The signed-in account's own name and id (the page shows "Connected as {name}."). */
  async function fetchAccount(accessTokenValue) {
    let response;
    try {
      response = await send(`${endpoints.apiBaseUrl}/users/me`, { method: "GET", headers: withAuth({}, accessTokenValue).headers }, requestTimeoutMs);
    } catch (err) {
      log.warn(`[box-files] the account could not be read (${codeOf(err)})`);
      throw new BoxFilesError("request_failed");
    }
    if (!response || !response.ok) throw new BoxFilesError("request_failed");
    const json = await jsonQuietly(response);
    const id = json && json.id !== undefined && json.id !== null ? String(json.id) : null;
    const name = typeof json?.name === "string" && json.name.trim() ? json.name.trim().slice(0, 200) : null;
    if (!id && !name) throw new BoxFilesError("request_failed");
    return { id, name };
  }

  /**
   * Store the whole sign-in (app + pair + account) as one document, and mask it.
   *
   * The write is INSIDE this client's own lock, with the unlocked writer, and the generation bump
   * happens BEFORE the bytes land in the same lock. That is what closes the gap between the file and
   * this process: a write retry (or a refresh) that was already queued behind this lock sees the new
   * generation the moment it gets in, so it can never write the older grant back over the sign-in.
   */
  async function storeSession({ clientId, clientSecret, tokens, account } = {}) {
    const doc = {
      clientId,
      clientSecret,
      accessToken: tokens?.accessToken ?? null,
      refreshToken: tokens?.refreshToken ?? null,
      expiresAt: tokens?.expiresAt ?? null,
      account: account ?? null,
      refreshedAt: new Date(now()).toISOString(),
      needsReconnect: false,
    };
    // The client secret STAYS (the instance's service list); the pair rotates (the display mask).
    await mask([clientSecret]);
    await maskPair([doc.accessToken, doc.refreshToken]);
    // A first sign-in may be the first thing this home ever does: the lock is a file BESIDE the
    // credential, so its directory has to exist before the lock can be taken.
    ensureBoxFilesSecretsDir({ crowHome: home() });
    await withLock(boxFilesSecretsPath(home()), async () => {
      // A sign-in is a NEW grant: a refresh or retry that started before it holds a pair nobody owns
      // any more, so the generation bump makes it discard its result instead of writing it back.
      generation += 1;
      await writeSecretsUnlocked({ crowHome: home(), secrets: doc });
      mem = { ...doc };
      pendingWrite = null;
      pendingGeneration = generation;
      needsReconnect = false;
      clearRetryTimer();
    }, lockOptions);
    return doc;
  }

  /**
   * Save the app's client id and secret. The whole read-modify-write happens INSIDE the file lock:
   * the pair is taken from the FILE read right here — never from this process's memory, unless this
   * process is still holding a write of its OWN that has not landed yet (which is newer than the
   * file) — so a rotation that another gateway made while the owner was pasting an app is kept, and
   * a pair this process merely remembers can never be written back over it. Only client_id/client_secret
   * change; a DIFFERENT app id invalidates the old grant, so the tokens are dropped (and the
   * generation is bumped, so anything already queued behind this lock discards its result).
   */
  async function saveCredentials({ clientId, clientSecret } = {}) {
    const wantedId = typeof clientId === "string" ? clientId.trim() : "";
    let sameApp = false;
    const written = await withLock(boxFilesSecretsPath(home()), async () => {
      const stored = load().secrets;
      sameApp = Boolean(stored) && stored.clientId === wantedId;
      // A different app registration is a NEW grant: nothing queued behind this lock may land the
      // old app's pair afterwards.
      if (!sameApp) generation += 1;
      // IN MEMORY is newer than the file ONLY while a write of our own is still pending.
      const pending = pendingWrite !== null && pendingWrite.accessToken ? pendingWrite : null;
      const pair = sameApp ? (pending || stored) : null;
      // The reconnect latch survives an app save: saving the SAME app changes no grant, so nothing
      // about the renewal changed. A different app id drops the pair (and with it the latch).
      const latched = sameApp && (needsReconnect || pair?.needsReconnect === true);
      const doc = {
        clientId,
        clientSecret,
        accessToken: pair?.accessToken ?? null,
        refreshToken: pair?.refreshToken ?? null,
        expiresAt: pair?.expiresAt ?? null,
        account: pair?.account ?? null,
        refreshedAt: pair?.refreshedAt ?? null,
        needsReconnect: latched,
      };
      await mask([clientSecret]);
      await maskPair([doc.accessToken, doc.refreshToken]);
      await writeSecretsUnlocked({ crowHome: home(), secrets: doc });
      return doc;
    }, lockOptions);
    // The file now holds exactly what this process holds: nothing is pending, nothing is newer. A
    // DIFFERENT app drops the pair, and with it any pair still waiting to be written under the old
    // registration.
    mem = written.accessToken ? { ...written } : null;
    if (pendingWrite && (!sameApp || pendingWrite.refreshToken === written.refreshToken)) pendingWrite = null;
    if (!pendingWrite) clearRetryTimer();
    // A credential with no pair (a new app, or one not signed in yet) has nothing left to reconnect.
    needsReconnect = written.accessToken ? written.needsReconnect === true : false;
    return written;
  }

  /**
   * Disconnect: delete the LOCAL credential first, whatever happens, then ask Box to revoke the
   * refresh token.
   *
   * Answers `{deleted, revoked}`. `deleted` is the only thing that lets the page say
   * "Disconnected": the LOCAL file is what the owner disconnects, and a delete that throws (or a
   * lock that cannot be taken) means it is still there. In that case Box is NOT asked to revoke
   * anything — the file still holds the grant, and revoking it would leave a dead token on disk for
   * the next refresh to spend. `revoked` says the revoke reached Box (a refused revoke still
   * reached it).
   * @returns {Promise<{deleted: boolean, revoked: boolean}>}
   */
  async function disconnect() {
    // A live rotation finishes FIRST: the grant Box currently honours is only known once Box has
    // answered, and that is the one to revoke.
    if (inFlight) { try { await inFlight; } catch { /* nothing to revoke from a dead renewal */ } }

    let snapshot = null;
    let deleted = false;
    try {
      await withLock(boxFilesSecretsPath(home()), async () => {
        // The snapshot is taken INSIDE the lock, right before the delete, from the FILE — the grant
        // Box currently honours is whatever the newest rotation saved there. This process's memory
        // is used only while a write of its OWN has not landed yet (it is newer than the file then),
        // exactly as the app save decides: a pair memory merely remembers is never the one revoked.
        const read = load();
        const pending = pendingWrite !== null && pendingWrite.accessToken ? pendingWrite : null;
        const mine = pending || read.secrets || null;
        snapshot = mine
          ? { refreshToken: mine.refreshToken || null, clientId: mine.clientId || null, clientSecret: mine.clientSecret || null }
          : null;
        try {
          await deleteSecretsUnlocked({ crowHome: home() });
        } catch (err) {
          // The file is still there and still holds the grant. Nothing is forgotten here (the
          // generation, the pair in memory and a pending write all stay as they were), so the owner
          // can simply try again.
          log.warn(`[box-files] the local credential could not be deleted (${codeOf(err)})`);
          return;
        }
        // "Deleted" means the file is GONE, not that the unlink call returned: the page may only
        // say "Disconnected" when there is nothing left to refresh from.
        let present = false;
        try {
          lstatSync(boxFilesSecretsPath(home()));
          present = true;
        } catch (err) {
          present = !(err && err.code === "ENOENT");
        }
        if (present) {
          log.warn("[box-files] the local credential is still on disk after the delete");
          return;
        }
        // From here on every refresh and retry that was already running belongs to a grant nobody
        // holds: the bump makes each of them discard its result, so nothing writes the file back.
        deleted = true;
        generation += 1;
        mem = null;
        pendingWrite = null;
        pendingGeneration = 0;
        needsReconnect = false;
        clearRetryTimer();
      }, lockOptions);
    } catch (err) {
      // The lock could not be taken: the file was never opened, let alone removed, so the grant it
      // holds is still live and must not be revoked.
      log.warn(`[box-files] the local credential could not be removed (${codeOf(err)})`);
      return { deleted: false, revoked: false };
    }

    if (!deleted) return { deleted: false, revoked: false };
    if (!snapshot || !snapshot.refreshToken || !snapshot.clientId || !snapshot.clientSecret) {
      return { deleted: true, revoked: false };
    }
    const body = new URLSearchParams({ client_id: snapshot.clientId, client_secret: snapshot.clientSecret, token: snapshot.refreshToken });
    try {
      const response = await send(endpoints.revokeUrl, { method: "POST", headers: FORM_HEADERS, body: body.toString() }, refreshTimeoutMs);
      return { deleted: true, revoked: Boolean(response && response.ok) };
    } catch (err) {
      log.warn(`[box-files] Box could not be reached to revoke the access (${codeOf(err)})`);
      return { deleted: true, revoked: false };
    }
  }

  /* ------------------------------------------------------------------- status */

  /** What the page and the tools are told. Never a value. */
  function status() {
    const read = load();
    const snapshot = mem && mem.accessToken ? { ...read, secrets: { ...(read.secrets || {}), ...mem }, connected: true } : read;
    return {
      connected: Boolean(snapshot.connected && !needsReconnect),
      needsReconnect,
      reason: read.reason,
      account: read.secrets?.account || mem?.account || null,
    };
  }

  /* --------------------------------------------------------------- keep-alive */

  /** When Box last issued a pair, from the file (`null` for a credential that predates the stamp). */
  function refreshedAtOf(secrets) {
    const raw = secrets && typeof secrets.refreshedAt === "string" ? secrets.refreshedAt : "";
    const at = Date.parse(raw);
    return Number.isFinite(at) ? at : null;
  }

  /**
   * The daily check: renew the grant when the FILE says Box last issued a pair more than a week ago.
   * A restart therefore cannot leave an unused refresh token to age out at Box; a credential with no
   * stamp (written before the marker existed) is left to the weekly tick, and a latched one is never
   * spent again.
   */
  async function keepAliveCheck() {
    if (needsReconnect) return false;
    const read = load();
    if (!read.connected) return false;
    const last = refreshedAtOf(read.secrets);
    if (last === null) return false;
    if (now() - last <= keepAliveMs) return false;
    try {
      await refreshNow({ force: true });
      return true;
    } catch {
      // The refresh itself latched and rang, or Box had a bad moment: the next check tries again.
      return false;
    }
  }

  /** The quiet weekly refresh that keeps an unused refresh token from aging out at Box. */
  async function keepAliveTick() {
    const read = load();
    if (!read.connected) return false;
    try {
      await refreshNow({ force: true });
      return true;
    } catch (err) {
      // The refresh itself already rang the needs-reconnect bell (or latched nothing on a 429/5xx).
      return false;
    }
  }

  function startDailyCheck() {
    if (dailyCheckTimer !== null) return false;
    dailyCheckTimer = setTimer(() => {
      dailyCheckTimer = null;
      return keepAliveCheck()
        .catch(() => false)
        .finally(() => { if (dailyCheckTimer === null && keepAliveTimer !== null) startDailyCheck(); });
    }, checkMs);
    try { dailyCheckTimer?.unref?.(); } catch { /* a test handle */ }
    return true;
  }

  function startKeepAlive() {
    if (keepAliveTimer === null) {
      keepAliveTimer = setTimer(() => {
        keepAliveTimer = null;
        return keepAliveTick().finally(() => { if (keepAliveTimer === null) scheduleKeepAlive(); });
      }, keepAliveMs);
      try { keepAliveTimer?.unref?.(); } catch { /* a test handle */ }
    }
    startDailyCheck();
    if (!bootChecked) {
      // RIGHT AFTER BOOT is the FIRST check: a gateway that was down for a fortnight must renew at
      // once, not a day from now.
      bootChecked = true;
      void keepAliveCheck().catch(() => false);
    }
    return true;
  }

  function scheduleKeepAlive() {
    try {
      startKeepAlive();
    } catch (err) {
      log.warn(`[box-files] the keep-alive could not be scheduled (${codeOf(err)})`);
    }
  }

  function stopKeepAlive() {
    if (keepAliveTimer !== null) {
      try { clearTimer(keepAliveTimer); } catch { /* gone */ }
      keepAliveTimer = null;
    }
    if (dailyCheckTimer !== null) {
      try { clearTimer(dailyCheckTimer); } catch { /* gone */ }
      dailyCheckTimer = null;
    }
  }

  return {
    status,
    accessToken,
    refreshNow,
    boxFetch,
    retryPendingWrite,
    exchangeCode,
    fetchAccount,
    storeSession,
    saveCredentials,
    disconnect,
    startKeepAlive,
    stopKeepAlive,
    keepAliveTick,
    keepAliveCheck,
  };
}

export default createBoxFilesClient;