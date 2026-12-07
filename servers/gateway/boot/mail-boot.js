/**
 * boot/mail-boot.js — decide whether this gateway runs Crow Mail's sync supervisor, build it, and
 * publish it where the private API can find it.
 *
 * Three things gate it, and all three are read here rather than in the supervisor: `CROW_MAIL=1`
 * (the feature flag), a real dashboard gateway (`--no-auth` runs no owner's mail), and
 * `CROW_DISABLE_MAIL_SYNC !== "1"`. Behind a closed gate nothing is built at all — no adapter
 * factory, no credentials reader, no supervisor, no claim lookup — so an instance that never turned
 * mail on opens no connection and writes no row. The one thing that does not wait for all three is the
 * account-removal guard below: it follows `mailEnabled()` alone, because a removal has to cancel an
 * account's unsent mail on a box that has sync switched off too.
 *
 * When the gate is open this module:
 *
 *   1. reads the keychain (`createMailCredentials({db})`), which is the only plaintext path and is
 *      handed to the supervisor, which in turn hands it to the adapter factory;
 *   2. builds `adapterFactory({account, credentials})` — the pinned supervisor signature — as the real
 *      IMAP/SMTP adapter, with a per-account OAuth token provider from this module's provider registry
 *      (mail/oauth/registry.js) for an account that signs in with XOAUTH2, and the rotation writer for
 *      the injected single-provider test seam (plan 5);
 *   3. wraps the claims module for the supervisor's two hooks. `makeIsClaimedElsewhere` answers
 *      `{claimed, instanceName}` while the supervisor tests `=== true`, so a loser is `true` from this
 *      side; `refreshClaim(db, address, …)` takes an address while the supervisor passes a whole
 *      account, so it is bound here with this instance's id and name. Claims are written when an
 *      account is connected (the API's route), never here — a refresh only rewrites our own live row;
 *   4. starts the supervisor WITHOUT awaiting the first full sync. `start()` already never throws and
 *      runs each account concurrently, so one unreachable server neither delays boot nor stops another
 *      account; the rejection is caught here anyway and logged as a code;
 *   5. calls `setMailApiRuntime({supervisor, adapterFactory})` so every later request shares this
 *      running supervisor instead of building its own;
 *   6. publishes the same supervisor to the send service (`setMailSendSupervisor`) and, only when
 *      `mailEnabled()`, registers the two scheduler hooks this module owns: `mail-send` (which delivers
 *      held and scheduled sends) and `mail-oauth-watch` (plan 5, Task 6 — the one bell, once per
 *      Testing-mode Google grant, five days before Google ends the sign-in). The account-removal guard
 *      (`onAccountDeleting`, which cancels an account's unsent mail
 *      before its rows go) follows the flag alone and is registered ahead of the sync gate, so a box
 *      that runs no supervisor still cancels a removed account's unsent mail. `stop()` unregisters
 *      all three, clears the supervisor and then closes what it opened, so no tick outlives the
 *      connection it would borrow and no removal runs against a stopped mail service.
 *
 * `startMailSync` never throws: every failure is caught and reported through the log sink as an event
 * name and a MailError code, never as an error's text (a library's message can quote a server reply or
 * a username, and a password must never reach a log).
 *
 * One start at a time: the start in flight is published before its first await, so two concurrent
 * calls build one supervisor and receive the same handle. `stopMailSync` closes a gate that a start
 * still awaiting something checks after that await — it stops what it built and reports
 * `started: false` instead of publishing a supervisor the shutdown drain would not wait for.
 *
 * The handle it returns carries `stop()`: the supervisor is stopped (its timers, watchers and
 * connections), the API runtime is cleared, and a db client this module opened itself is closed.
 * `stop()` is idempotent, and the shutdown path in servers/gateway/index.js reaches it through
 * `stopMailSync()`, which stops whatever handle is current. `post-listen.js` is the only caller of
 * `startMailSync`, and it calls it after the server is listening.
 *
 * Every dependency is injectable (a supervisor factory, an adapter factory, a credentials reader, the
 * local instance, the clock and timers, the runtime setters) so the decision and the wiring are
 * testable without a gateway or a mailbox.
 */
import { createDbClient } from "../../db.js";
import { cleanPeerName } from "../../shared/peer-label.js";
import { createNotification } from "../../shared/notifications.js";
import { getInstance, getOrCreateLocalInstanceId } from "../instance-registry.js";
import { createImapSmtpAdapter } from "../mail/adapter/imap-smtp.js";
import { makeIsClaimedElsewhere, refreshClaim as refreshOwnClaimInDb } from "../mail/claims.js";
import { createMailCredentials, createRotationWriter } from "../mail/credentials.js";
import { createTokenProviderRegistry } from "../mail/oauth/registry.js";
import { registerOauthWatchHook } from "../mail/oauth/watch.js";
import { ACCOUNT_REMOVED_REASON, transition } from "../mail/drafts/store.js";
import { botWatchEnabled, mailEnabled } from "../mail/flag.js";
import { registerBotWatchHook } from "../mail/bot-watch/watch.js";
import { MailError, toMailError } from "../mail/errors.js";
import { onAccountDeleting } from "../mail/store/accounts.js";
import { createMailSupervisor, shouldRunMailSync } from "../mail/sync/supervisor.js";
import { registerMailSendHook } from "../mail/send/hook.js";
// The two attachment readers the sweep's own preflight needs (a thread attachment's raw bytes, and
// Crow storage's, which has no owner-checked read yet). Bound here to this start's db client and
// supervisor so a held or scheduled send resolves an attachment exactly as the routes do.
import { makeDraftReaders } from "../mail/drafts/readers.js";
import { setMailSendSupervisor } from "../mail/send/send-service.js";
import { clearMailApiRuntime, setMailApiRuntime } from "../routes/mail-api.js";

/** The current handle, so the shutdown path can reach the supervisor `startMailSync` started. */
let currentHandle = null;

/**
 * The start in flight, or null. Published before the first await so two concurrent calls build one
 * supervisor and hand back one handle instead of one each.
 */
let starting = null;

/**
 * Set by `stopMailSync` and cleared at the top of a start: a start that is still awaiting something
 * when shutdown begins must not publish a runtime or leave a supervisor running behind the drain.
 */
let shuttingDown = false;

/**
 * The mail-send scheduler hook this boot registered, or null. Kept here rather than in the handle
 * because the shutdown path reaches it through `stopMailSync` as well as through the handle's `stop()`.
 */
let currentMailSendHook = null;

/**
 * The reconnect-watch scheduler hook this boot registered, or null. Same lifetime as the send hook
 * (plan 5, Task 6): one per process, registered only when mail is on, taken back on the way down.
 */
let currentOauthWatchHook = null;

/**
 * The bot mail watch's scheduler hook (#61 PR 1), or null. Registered only when botWatchEnabled(env)
 * (CROW_MAIL=1 and CROW_MAIL_BOT_WATCH=1, from the environment, never from crow.db). It records inbound
 * mail for bots' mail gateways and sends nothing.
 */
let currentBotWatchHook = null;

/** Take back the scheduler hook this module registered, if any. Idempotent, and never a reason to fail. */
function stopMailSendHook() {
  const hook = currentMailSendHook;
  currentMailSendHook = null;
  if (hook == null) return;
  try {
    hook.unregister();
  } catch {
    // Unregistering is bookkeeping at shutdown; the process is going down either way.
  }
}

/** Take back the reconnect watch's hook, if any. Idempotent, like the send hook's own stop. */
function stopOauthWatchHook() {
  const hook = currentOauthWatchHook;
  currentOauthWatchHook = null;
  if (hook == null) return;
  try {
    hook.unregister();
  } catch {
    // As above.
  }
}

/** Take back the bot mail watch's hook, if any. Idempotent. */
function stopBotWatchHook() {
  const hook = currentBotWatchHook;
  currentBotWatchHook = null;
  if (hook == null) return;
  try {
    hook.unregister();
  } catch {
    // As above.
  }
}

/** One log line: an event name and, when there is one, an allow-listed code. Nothing else. */
function defaultLog(line) {
  const event = typeof line?.event === "string" ? line.event : "event";
  const code = typeof line?.code === "string" ? ` ${line.code}` : "";
  const reason = typeof line?.reason === "string" ? ` ${line.reason}` : "";
  console.log(`[mail] ${event}${reason}${code}`);
}

/** Why the gate is closed, in the words the handle reports. */
function gateReason({ env, noAuth }) {
  if (!mailEnabled(env)) return "disabled";
  if (noAuth === true) return "no_auth";
  return "sync_disabled";
}

/** This instance's id and display name: given, computed by the caller, or read from the registry. */
async function resolveLocalInstance(db, given) {
  if (typeof given === "function") {
    const value = await given(db);
    return {
      instanceId: value?.instanceId ?? null,
      instanceName: cleanPeerName(value?.instanceName),
    };
  }
  if (given != null && typeof given === "object") {
    return {
      instanceId: given.instanceId ?? null,
      instanceName: cleanPeerName(given.instanceName),
    };
  }
  const instanceId = getOrCreateLocalInstanceId();
  let instanceName = "";
  try {
    instanceName = cleanPeerName((await getInstance(db, instanceId))?.name);
  } catch {
    // A missing registry row is not a reason to refuse to sync: the claim just carries no name.
    instanceName = "";
  }
  return { instanceId, instanceName };
}

/**
 * The production adapter factory, in the pinned supervisor shape: `({account, credentials})` in, an
 * adapter out. The credentials reader comes from the supervisor (it passes the reader it was built
 * with).
 *
 * An OAuth account gets a THIN provider that asks the registry for its account's provider on every call,
 * never the provider object itself: a `forget()` (an account removal, or a fresh grant) retires the
 * provider, and an adapter built before it would otherwise drag the retired object around for its whole
 * life and answer AUTH_FAILED/`retired` to a sign-in that should have succeeded. The registry still
 * answers the SAME object for the same account (one cache, one refresh in flight, one rotation writer);
 * the adapter just never holds on to it. That registry provider is also the single writer of a rotated
 * refresh token (mail/oauth/token-provider.js), so an adapter built on it is handed NO rotation writer
 * (a second writer would store the same rotation twice). An injected single `tokenProvider` (the test
 * seam) is the other way round: it does not write anything itself, so the adapter keeps its rotation
 * writer. The adapter's `onTokenRotated` takes the token alone (its own contract); the writer is
 * `createRotationWriter`'s `(accountId, {refreshToken})`, so the factory binds the account id here — the
 * one place that knows which account the adapter is for. Password accounts are untouched by both —
 * `authFor` never asks a provider for one.
 */
function defaultAdapterFactory(credentials, { tokenProvider = null, tokenProviderFor = null } = {}) {
  const writeRotation = createRotationWriter(credentials);
  return function adapterFactory({ account, credentials: reader } = {}) {
    const usesRegistry = account != null && account.authKind === "xoauth2" && typeof tokenProviderFor === "function";
    const perAccount = usesRegistry
      ? (request) => {
        // The CURRENT provider, every call: `forget()` is what ends the old one, and a reconnect is a
        // new provider this adapter never had to be rebuilt to see.
        const current = tokenProviderFor(account.id);
        if (typeof current !== "function") throw new MailError("AUTH_FAILED");
        return current(request);
      }
      : null;
    return createImapSmtpAdapter({
      account,
      credentials: reader ?? credentials,
      tokenProvider: perAccount ?? (typeof tokenProvider === "function" ? tokenProvider : null),
      // The registry's provider writes its own rotations; the injected single provider does not.
      onTokenRotated: usesRegistry
        ? null
        : (refreshToken) => writeRotation(account.id, { refreshToken }),
    });
  };
}

/**
 * The title of the one bell an account's removal rings. The text never carries an address, a subject
 * or a body, and the title says only which part of Crow is speaking (the schedule service's own
 * `MISSED_TITLE`, kept here too so this module needs no send or schedule service on its import path).
 */
export const MAIL_NOTIFICATION_TITLE = "Crow Mail";

/**
 * The bell a removal rings: it says what Crow did to the account's unsent mail and nothing about the
 * mail itself (the operator-approved copy's own sentence for this bell).
 */
export const ACCOUNT_REMOVED_BELL_BODY = "Unsent messages for a removed account were cancelled.";

/**
 * The `fail_reason` a discarded draft carries once its account is gone (Q2 option 1: the mail is
 * cancelled and one bell says so).
 */
export const ACCOUNT_REMOVED_DISCARD_REASON = "Account removed";

/** The states a removal turns into `discarded`: everything still waiting on the person or on a tick. */
const REMOVABLE_DRAFT_STATES = Object.freeze(["draft", "failed", "missed", "holding", "scheduled"]);

/**
 * The account-removal guard (plan 3, Task 13; Q2 option 1: cancel the unsent mail and say so, never
 * block the removal). Registered with `onAccountDeleting`, so it runs before `deleteAccount` opens its
 * transaction, while the account and its drafts are still whole.
 *
 * In order:
 *
 *  1. every `draft|failed|missed|holding|scheduled` draft of the account becomes `discarded` through
 *     the store's guarded `transition()`, with the fixed reason above — a `holding` or `scheduled`
 *     one loses its tap seal in the same UPDATE, so nothing a person tapped can still go out;
 *  2. a row that is `sending` cannot be confirmed either way, so it becomes `unknown` with the
 *     `account_removed` reason, and so does every row that was already `unknown`. No reconcile can run
 *     for them (there is no adapter for an account that is gone), so the sweep skips them and the card
 *     keeps its "we could not confirm" line. A send still in flight can settle its own row by its
 *     `claim_token` after this, which is the honest outcome;
 *  3. one bell, `source: "mail"`, whose text carries no address, subject or body. A settings filter
 *     that drops the type (a null from `createNotification`) is fine: nothing depends on the bell;
 *  4. the drafts this hook discarded are deleted with their revisions, voice notes and comments — the
 *     `unknown` ones are kept, because they are the only thing that can still tell the person a
 *     message may have gone out. `sent` rows stay too: the daily retention prune owns them.
 *
 * Nothing here refuses and nothing here throws for a live draft: removal is never blocked. A draft row
 * that moves under the loop (a delivery claiming it, a person discarding it) simply fails its own
 * guarded write and is left as it is. `mark` is the run's own account of what it did.
 *
 * @param {object} db the crow.db client `deleteAccount` was handed
 * @param {string} accountId the account about to be removed
 * @param {{now?: number|(() => number), createNotification?: Function}} [deps] the test seam
 * @returns {Promise<{discarded: number, unknown: number, deleted: number}>}
 */
export async function guardAccountRemoval(db, accountId, deps = {}) {
  const result = { discarded: 0, unknown: 0, deleted: 0 };
  if (typeof accountId !== "string" || !accountId) return result;
  const clock = deps.now ?? Date.now;
  const read = Number(typeof clock === "function" ? clock() : clock);
  // A clock a caller injected badly is never a reason to block a removal: the system clock answers.
  const now = Number.isFinite(read) && read >= 0 ? Math.floor(read) : Date.now();
  const ring = typeof deps.createNotification === "function" ? deps.createNotification : createNotification;

  const { rows } = await db.execute({
    sql: "SELECT id, state, fail_reason FROM mail_drafts WHERE account_id = ?",
    args: [accountId],
  });
  for (const raw of rows) {
    const id = String(raw.id);
    const state = String(raw.state);
    if (REMOVABLE_DRAFT_STATES.includes(state)) {
      const moved = await transition(db, id, [state], "discarded",
        { fail_reason: ACCOUNT_REMOVED_DISCARD_REASON }, { now });
      if (moved) result.discarded += 1;
      continue;
    }
    if (state === "sending") {
      const moved = await transition(db, id, ["sending"], "unknown",
        { fail_reason: ACCOUNT_REMOVED_REASON }, { now });
      if (moved) result.unknown += 1;
      continue;
    }
    if (state === "unknown" && raw.fail_reason !== ACCOUNT_REMOVED_REASON) {
      // The reason is the row's own record that no check will ever run for it; a row that already
      // carries it is left alone, so a second guard on the same account changes nothing.
      const marked = await db.execute({
        sql: `UPDATE mail_drafts SET fail_reason = ?, updated_at = ?
               WHERE id = ? AND state = 'unknown' AND (fail_reason IS NULL OR fail_reason <> ?)`,
        args: [ACCOUNT_REMOVED_REASON, now, id, ACCOUNT_REMOVED_REASON],
      });
      if (marked.rowsAffected === 1) result.unknown += 1;
    }
  }

  if (result.discarded + result.unknown > 0) {
    // One bell for the account, and a filtered type or a failing creator is not a failed removal.
    try {
      await ring(db, {
        title: MAIL_NOTIFICATION_TITLE,
        body: ACCOUNT_REMOVED_BELL_BODY,
        type: "attention",
        source: "mail",
        priority: "normal",
      });
    } catch {
      // Nothing depends on the bell: the cards carry the states.
    }
  }

  // The drafts this hook discarded go with their revisions, voice notes and comments, in one
  // transaction. The `unknown` rows stay (with their own children): they are the only record that a
  // message may have gone out, and the card still has to be able to say so.
  const doomed = await db.execute({
    sql: "SELECT id FROM mail_drafts WHERE account_id = ? AND state = 'discarded'",
    args: [accountId],
  });
  if (doomed.rows.length) {
    result.deleted = await db.runTransaction((run) => {
      let deleted = 0;
      for (const raw of doomed.rows) {
        const id = String(raw.id);
        const removed = run({
          sql: "DELETE FROM mail_drafts WHERE id = ? AND state = 'discarded'",
          args: [id],
        });
        if (removed.rowsAffected !== 1) continue;
        run({ sql: "DELETE FROM mail_draft_comments WHERE draft_id = ?", args: [id] });
        run({ sql: "DELETE FROM mail_draft_voice WHERE draft_id = ?", args: [id] });
        run({ sql: "DELETE FROM mail_draft_revisions WHERE draft_id = ?", args: [id] });
        deleted += 1;
      }
      return deleted;
    });
  }
  return result;
}

/** The account-removal hook this module registered, or null. */
let currentAccountRemovalHook = null;

/** Register the removal guard once. Idempotent, so a restart does not stack the same hook twice. */
function startAccountRemovalHook() {
  if (currentAccountRemovalHook != null) return currentAccountRemovalHook;
  currentAccountRemovalHook = onAccountDeleting((db, accountId) => guardAccountRemoval(db, accountId));
  return currentAccountRemovalHook;
}

/** Take the removal guard back. Idempotent, and never a reason to fail a shutdown. */
function stopAccountRemovalHook() {
  const off = currentAccountRemovalHook;
  currentAccountRemovalHook = null;
  if (off == null) return;
  try {
    off();
  } catch {
    // Bookkeeping at shutdown; the process is going down either way.
  }
}

/**
 * The gate is closed: a handle that says so and takes back the one thing a closed-gate start can have
 * registered — the account-removal guard.
 */
function stoppedHandle(reason) {
  return {
    started: false,
    reason,
    supervisor: undefined,
    tokenProviders: null,
    async stop() {
      stopAccountRemovalHook();
    },
  };
}

/**
 * Start Crow Mail's sync supervisor, if this process should run one at all.
 *
 * @param {object} [options]
 * @param {object} [options.db] the crow.db client; one is opened (and later closed) when absent
 * @param {object} [options.env] `process.env` by default
 * @param {boolean} [options.noAuth] the `--no-auth` gateway flag
 * @param {(line: object) => void} [options.log] receives `{event, code?}` lines only
 * @param {Function} [options.createSupervisor] `createMailSupervisor`; the test seam
 * @param {Function} [options.adapterFactory] `({account, credentials}) => adapter`
 * @param {object} [options.credentials] the keychain reader; `createMailCredentials({db})` by default
 * @param {string} [options.crowHome] passed to the keychain when this module builds the reader
 * @param {Function|null} [options.tokenProvider] OAuth provider (plan 5): one provider for every
 *   xoauth2 account. The test seam; production takes the registry below instead
 * @param {object|null} [options.tokenProviders] an already-built token provider registry
 *   (`{tokenProviderFor, forget}`), used as it is
 * @param {{tokenUrl?: string}} [options.oauthEndpoints] TEST ONLY: point the registry's token POST at a
 *   local fake provider
 * @param {Function} [options.markAuthFailed] the caller's own hook for a dead grant
 *   (`(accountId) => …`); NONE by default — the provider latches the dead grant in memory and the sync
 *   supervisor writes the account's `auth_failed` status and rings its one notice
 * @param {object|Function} [options.localInstance] `{instanceId, instanceName}` or `(db) => …`
 * @param {Function} [options.now]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @param {Function} [options.random]
 * @param {Function} [options.notify] `(title, body) => Promise`
 * @param {Function} [options.openDb] `createDbClient`; used only when `db` is absent
 * @param {Function} [options.setRuntime]
 * @param {Function} [options.clearRuntime]
 * @returns {Promise<{started: boolean, supervisor?: object, reason?: string, stop: Function}>}
 *   never rejects
 */
export async function startMailSync(options = {}) {
  // One supervisor per process: a second call adopts the running handle, or joins the start already
  // in flight, instead of opening a second worker per account (the boot path calls this once, and the
  // tests must not leak one into the next).
  if (currentHandle != null && currentHandle.started === true) return currentHandle;
  if (starting != null) return starting;
  const attempt = beginStart(options);
  starting = attempt;
  try {
    return await attempt;
  } finally {
    if (starting === attempt) starting = null;
  }
}

/** The body of one start, after the module-level gate that keeps it to one at a time. */
async function beginStart(options) {
  const noAuth = options.noAuth === true;
  const log = typeof options.log === "function" ? options.log : defaultLog;
  const openDb = typeof options.openDb === "function" ? options.openDb : createDbClient;
  const publishRuntime = typeof options.setRuntime === "function" ? options.setRuntime : setMailApiRuntime;
  const unpublishRuntime = typeof options.clearRuntime === "function"
    ? options.clearRuntime
    : clearMailApiRuntime;

  const env = options.env ?? process.env;
  // A start re-opens the gate a shutdown closed, whatever the previous start left behind.
  shuttingDown = false;
  // A log sink that throws is never a reason to fail boot or a shutdown.
  const say = (line) => {
    try {
      log(line);
    } catch {
      // Nothing to say about a sink that cannot take a line.
    }
  };

  // The account-removal guard follows the feature flag alone, ahead of the sync gate: removing an
  // account cancels its unsent mail on a box whose sync is switched off — or which runs no supervisor
  // at all — as much as on one that syncs. With the flag off there are no draft tables to look at, so
  // nothing registers.
  if (mailEnabled(env)) startAccountRemovalHook();

  if (!shouldRunMailSync({ env, noAuth })) {
    const reason = gateReason({ env, noAuth });
    say({ event: "not_started", reason });
    return stoppedHandle(reason);
  }

  let db = options.db ?? null;
  let ownsDb = false;
  let supervisor = null;

  /** Undo what this start built: stop its supervisor and close a db client it opened itself. */
  async function unwind() {
    // Before the supervisor goes: no removal may reach a service this start is abandoning.
    stopAccountRemovalHook();
    if (supervisor != null && typeof supervisor.stop === "function") {
      try {
        await supervisor.stop();
      } catch {
        // The start is being abandoned; a stop that fails too changes nothing.
      }
    }
    if (ownsDb && db != null) {
      try {
        db.close();
      } catch {
        // As above.
      }
    }
    if (currentHandle != null && currentHandle.supervisor === supervisor) currentHandle = null;
  }

  try {
    if (db == null) {
      db = openDb();
      ownsDb = true;
    }
    const credentials = options.credentials
      ?? createMailCredentials({ db, crowHome: options.crowHome });

    // The per-account token providers are built here unless a test injected the whole factory (or its
    // own single provider): the registry is what the routes and the send paths reach for, so it must
    // exist wherever the real adapter factory does. Building it reads nothing — a provider opens the
    // keychain and the network only when a token is actually asked for.
    let tokenProviders = options.tokenProviders ?? null;
    if (tokenProviders == null && typeof options.adapterFactory !== "function" && typeof options.tokenProvider !== "function") {
      tokenProviders = createTokenProviderRegistry({
        db,
        credentials,
        // TEST ONLY: points the token POST at a local fake provider; production passes nothing.
        ...(options.oauthEndpoints !== undefined ? { endpoints: options.oauthEndpoints } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(typeof options.markAuthFailed === "function" ? { markAuthFailed: options.markAuthFailed } : {}),
      });
    }

    const adapterFactory = typeof options.adapterFactory === "function"
      ? options.adapterFactory
      : defaultAdapterFactory(credentials, {
        tokenProvider: options.tokenProvider,
        tokenProviderFor: tokenProviders == null ? null : (accountId) => tokenProviders.tokenProviderFor(accountId),
      });
    const local = await resolveLocalInstance(db, options.localInstance);
    // Shutdown may have started while this awaited: nothing is built for a process that is going down.
    if (shuttingDown) {
      await unwind();
      say({ event: "not_started", reason: "shutting_down" });
      return stoppedHandle("shutting_down");
    }

    // The supervisor's hooks, in its own shapes (see the module comment): a strict boolean for the
    // claim check, and a one-account refresh bound to this instance's id and name.
    const claimOf = makeIsClaimedElsewhere(db, { localInstanceId: local.instanceId });
    const isClaimedElsewhere = async (account) => (await claimOf(account)).claimed === true;
    const refreshClaim = async (account) => {
      if (account == null || typeof account.address !== "string" || account.address === "") return;
      await refreshOwnClaimInDb(db, account.address, {
        localInstanceId: local.instanceId,
        instanceName: local.instanceName,
      });
    };

    const supervisorOptions = {
      db,
      credentials,
      adapterFactory,
      isClaimedElsewhere,
      refreshClaim,
      log: (line) => {
        say(line && typeof line === "object" ? line : { event: "event" });
      },
    };
    for (const key of ["now", "setTimer", "clearTimer", "random", "notify"]) {
      if (options[key] !== undefined) supervisorOptions[key] = options[key];
    }
    const createSupervisor = typeof options.createSupervisor === "function"
      ? options.createSupervisor
      : createMailSupervisor;
    supervisor = createSupervisor(supervisorOptions);

    // The last check before anything is published: a supervisor built while shutdown began is
    // stopped here rather than handed a first sync the drain will not wait for.
    if (shuttingDown) {
      await unwind();
      say({ event: "not_started", reason: "shutting_down" });
      return stoppedHandle("shutting_down");
    }

    const handle = {
      started: true,
      supervisor,
      // The one registry of per-account OAuth providers (`tokenProviderFor`), or null when a test
      // injected its own factory and there is nothing to keep. The routes reach it through
      // `tokenProviderForAccount()` below.
      tokenProviders,
      reason: undefined,
      stopped: false,
      stop,
    };
    currentHandle = handle;

    // The routes read the runtime per request, so this must happen before the first account is
    // reachable from the API.
    publishRuntime({ supervisor, adapterFactory });

    // Started, not awaited: a first full sync can run for minutes, and `start()` already runs each
    // account on its own and never throws. A rejection is caught here all the same and logged by code.
    Promise.resolve()
      .then(() => supervisor.start())
      .catch((err) => say({ event: "start_failed", code: toMailError(err).code }));

    // The send service's own defaults (`withAdapter`, `requestSync`) are this running supervisor's, so
    // held and scheduled sends deliver through the same borrowed connections the sync uses.
    setMailSendSupervisor(supervisor);

    // The scheduler tick that delivers those sends is registered only when mail is really on: behind a
    // closed gate nothing registers, and an instance that never turned mail on never looks at a draft
    // table. Its claim answer is the wrapper above, whose shape is `{claimed, instanceName}` — the
    // supervisor's own copy of it is the strict boolean underneath.
    if (mailEnabled(env)) {
      if (currentMailSendHook == null) {
        try {
          currentMailSendHook = registerMailSendHook(db, {
            isClaimedElsewhere: claimOf,
            ...makeDraftReaders({ db, supervisor }),
          });
        } catch (err) {
          // A hook that cannot register is a gateway without scheduled sends, never a failed boot.
          say({ event: "hook_failed", code: toMailError(err).code });
        }
      }
      // The reconnect watch (plan 5, Task 6): one bell, once per Testing-mode Google grant, five days
      // in — before Google ends the sign-in. Same scheduler, same lifetime, same rule that a hook that
      // cannot register costs a reminder and never a boot.
      if (currentOauthWatchHook == null) {
        try {
          currentOauthWatchHook = registerOauthWatchHook(db, options.now === undefined ? {} : { now: options.now });
        } catch (err) {
          say({ event: "hook_failed", code: toMailError(err).code });
        }
      }
      // The bot mail watch (#61 PR 1): off unless the environment also says CROW_MAIL_BOT_WATCH=1.
      if (botWatchEnabled(env)) {
        if (currentBotWatchHook == null) {
          try {
            currentBotWatchHook = registerBotWatchHook(db, { env });
          } catch (err) {
            say({ event: "hook_failed", code: toMailError(err).code });
          }
        }
      }
    }

    say({ event: "started" });
    return handle;

    /** Stop the supervisor, clear the runtime and close what this module opened. Idempotent. */
    async function stop() {
      if (handle.stopped === true) return;
      handle.stopped = true;
      if (currentHandle === handle) currentHandle = null;
      // The hook first: no tick may reach a supervisor this stop is taking away, or a db it closes.
      stopMailSendHook();
      stopOauthWatchHook();
      stopBotWatchHook();
      stopAccountRemovalHook();
      try {
        if (typeof supervisor.stop === "function") await supervisor.stop();
      } catch (err) {
        say({ event: "stop_failed", code: toMailError(err).code });
      }
      setMailSendSupervisor(null);
      try {
        unpublishRuntime();
      } catch {
        // Clearing the runtime is bookkeeping: it must not fail a shutdown.
      }
      if (ownsDb) {
        try {
          db.close();
        } catch {
          // Already closed is the only failure a client this module owns can have here.
        }
      }
    }
  } catch (err) {
    const code = toMailError(err).code;
    say({ event: "start_failed", code });
    await unwind();
    return stoppedHandle("error");
  }
}

/**
 * Stop the supervisor `startMailSync` started, if there is one. The gateway's shutdown path calls
 * this beside `stopScheduler()`, so no timer, watcher or connection outlives the drain window.
 *
 * A start still in flight is told to shut down here (it then stops what it built and reports
 * `started: false`); this returns whether a handle was there to stop, so it is `false` for that case.
 *
 * @returns {Promise<boolean>} whether a handle was there to stop
 */
export async function stopMailSync() {
  // Set before the handle is read: a start cannot slip a handle in after this line, because every
  // await in it is followed by a `shuttingDown` check.
  shuttingDown = true;
  const handle = currentHandle;
  currentHandle = null;
  if (handle == null) {
    // Nothing was started, so nothing may still point at a supervisor or a hook.
    stopMailSendHook();
    stopOauthWatchHook();
    stopBotWatchHook();
    stopAccountRemovalHook();
    setMailSendSupervisor(null);
    return false;
  }
  await handle.stop();
  return true;
}

/**
 * The reports send door's adapter source, for a sender that goes through the mail supervisor.
 *
 * The reports send door never builds a connection: it calls one injected
 * `deps.adapterFor(account, fn)` and this is the boot-built one for an IMAP/SMTP sender (a password, an
 * app password or XOAUTH2). It borrows the running supervisor's own short-lived action adapter through
 * `withAdapter(account.id, fn)` — the same seam Crow Mail's actions and its own sends use — so a report
 * mail costs no second connection and no mailbox sync is invented for it. Nothing is imported from
 * reports here: the door takes the function, this module does not know it exists.
 *
 * A gateway that runs no supervisor has nothing to send through, and answers NETWORK/`stopped` rather
 * than opening a connection of its own.
 *
 * A `transport='gmail_api'` branch arrives with PR 2a: the supervisor builds no worker for such an
 * account and its `withAdapter` answers NOT_FOUND, so that path will build a short-lived adapter off
 * the boot `adapterFactory` with the registry's `tokenProviderFor(account.id)` instead.
 *
 * @param {{id?: string}} account the sender row the door resolved
 * @param {(adapter: object) => Promise<any>} fn what to do with the borrowed adapter
 * @returns {Promise<any>}
 */
export function reportsAdapterFor(account, fn) {
  const handle = currentHandle;
  const supervisor = handle != null && handle.started === true ? handle.supervisor : null;
  if (supervisor == null || typeof supervisor.withAdapter !== "function") {
    return Promise.reject(new MailError("NETWORK", "stopped"));
  }
  return supervisor.withAdapter(account?.id, fn);
}

/**
 * The OAuth token provider this running supervisor keeps for one account, or null when no registry is
 * running (a closed gate, a start that injected its own factory, or a stopped service).
 *
 * This is the seam the dashboard uses: `servers/gateway/dashboard/index.js` mounts Crow Mail's API with
 * `tokenProviderFor` bound to this function, so a request that builds an adapter of its own (the API's
 * fallback factory) signs in with the same provider object the sync worker and every action adapter
 * use — one cache, one refresh in flight, one rotation writer.
 *
 * @param {string} accountId
 * @returns {Function|null}
 */
export function tokenProviderForAccount(accountId) {
  const handle = currentHandle;
  const registry = handle != null && handle.started === true ? handle.tokenProviders : null;
  if (registry == null || typeof registry.tokenProviderFor !== "function") return null;
  return registry.tokenProviderFor(accountId);
}

/**
 * Forget one account's provider — its removal, or a fresh grant that must not inherit the old cache or
 * the old dead-grant flag. Never a reason to fail a removal: a service that is not running has nothing
 * to forget, and the promise never rejects.
 *
 * It settles after a rotation write that was already in the air (the provider hands its in-flight
 * write to `retire()`), so the account's DELETE can await it and only then delete the sealed secrets:
 * the other order leaves a freshly written refresh token behind for the account it just removed.
 *
 * @param {string} accountId
 * @returns {Promise<void>}
 */
export async function forgetTokenProviderForAccount(accountId) {
  const handle = currentHandle;
  const registry = handle != null && handle.started === true ? handle.tokenProviders : null;
  if (registry == null || typeof registry.forget !== "function") return;
  try {
    await registry.forget(accountId);
  } catch {
    // Forgetting a cache entry is bookkeeping; the removal the caller asked for goes ahead.
  }
}