/**
 * The Phone bundle's OWNER-APPROVAL SEAL and dial ledger. HOST-ONLY: it holds the token-mac key.
 *
 * WHY. Every piece of Phone call state is in crow.db (`phone_calls`, `phone_suppression`), and a
 * contained bot has crow.db bound read-write. The dispatcher used to dial any row whose status read
 * 'approved', so a bot with a shell could INSERT one (any number, any goal, DTMF included), edit
 * the number or goal on an approved row, flip a pending row, replay a finished one, or delete the
 * suppression list and the call history that the daily cap and the 10-minute rule counted.
 *
 * THE SEAL. The owner's approval (the panel's approve route, and only it) writes
 * `approval_mac = macToken("phone:approval", canonical(fields))` — an `h1.` keyed hash under
 * `<CROW_HOME>/secrets/token-hmac.key`, which no bot can read — over the fields that decide WHAT
 * the call does and WHOM it reaches (`SEALED_FIELDS`), plus the approval's GENERATION and the
 * ledger's EPOCH. The canonical form is taken over the HYDRATED values the call is built from
 * (`store.getCall`'s object: `limits`/`shareable`/`created_by`/`deliver_to` parsed,
 * `allow_cloud` as the boolean the model choice reads), so a value that reads differently where the
 * call is placed (a TEXT `allow_cloud`, a re-ordered JSON) is a different MAC input. No coercion.
 *
 * THE LEDGER (`<CROW_HOME>/secrets/phone-approval-generations.json`, 0600 in the 0700 secrets
 * directory beside the key; read with O_NOFOLLOW + fstat, written temp + fsync + rename under an
 * exclusive lock published with link(), see THE LEDGER LOCK below). It holds:
 *   - `epoch`: random at creation and inside every MAC, so a ledger that is lost and re-created
 *     never re-validates an older seal;
 *   - `next`: the generation counter, never lowered;
 *   - `calls[<id>] = {g, state, at, n, k}`: the ONE approval this call may be dialled under. `state` is
 *     "approved" (sealed, not yet dialled), "used" (claimed by the dispatcher: one approval is one
 *     call) or "revoked" (the owner rejected or edited it). The dispatcher dials only a row whose MAC
 *     verifies AT the ledger's generation for that id, in state "approved"; a replayed seal (a done
 *     row flipped back to 'approved', an older seal after a re-approval) fails here by construction;
 *     `k` is the keyed fingerprint of the voice endpoint's key at approval (review round 2, I2:
 *     a key change after approval refuses the call, like a change to the sealed endpoint);
 *   - `dials: [{at, n}]`: every dial attempt (the daily cap and the 10-minute repeat rule count
 *     these, never crow.db rows);
 *   - `suppressed: [n…]`: the numbers a business asked not to be called again (only ever added,
 *     only from a call the gateway dialled, never copied from crow.db); `suppressed_full: true`
 *     once one could not be added for lack of room, which refuses every dial until the owner
 *     clears it (a full list fails closed instead of dropping a suppression);
 *   - `daily_cap`: the cap the owner saved through the Phone settings route.
 * Numbers (`n`) are HMAC-SHA256 under the ledger's own random `pepper`, so the file never carries a
 * plain number. That keeps them out of casual reads and copies; it is no protection against a
 * reader of the file itself (the pepper sits beside the hashes and the number space is small), and
 * that reader could read the key too.
 *
 * WHAT IS NOT SEALED, AND WHY: `status` (the lifecycle; the ledger's state is what gates a dial),
 * `token_hash` (the gateway's single-use start token, checked by `consumeToken` after this seal),
 * and the runtime and result columns written after the dial (`model_used`, `started_at`,
 * `ended_at`, `outcome`, `booking_json`, `summary`, `transcript_json`, `error`, `event_seq`,
 * `delivered`, `delivery_*`, `created_at`, `updated_at`): none of them decides what or whom a call
 * dials. A bot can still forge those (a fake outcome), which is a separate, smaller problem.
 *
 * FAIL CLOSED. No key, a foreign key (after `token-hmac.mjs --reset`), an unreadable or corrupt
 * ledger, a missing entry, a wrong state or generation, a MAC that does not verify: the row is never
 * dialled. Sealing throws instead of approving a call nothing could later verify.
 *
 * HOST-ONLY. `tests/bot-seed-import-guard.test.js` lists this module in GUARDED_MODULES: no
 * bot-reachable file (a bundle's server/ tree, scripts/pi-bots/**, a bot stdio server) may import
 * it. The bundle's panel/routes.js (gateway only) loads it and hands it to the dispatcher and the
 * store as an injected object.
 */
import {
  closeSync, constants as fsc, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { macToken, tokenMacKeyPath, verifyMacValue } from "./token-mac.js";
import { canonicalJson } from "./bot-def-mac.js";
import { ensureSecretsDir } from "./secrets-dir.js";

/** The MAC family (a reserved domain in token-mac's TOKEN_MAC_FAMILIES). */
export const PHONE_APPROVAL_FAMILY = "phone:approval";
export const PHONE_LEDGER_FILE = "phone-approval-generations.json";
/** The one reason a refused row carries (and the owner reads). */
export const APPROVAL_UNVERIFIED = "approval could not be verified";

/** The hydrated call fields inside the MAC: everything that decides what or whom a call does. */
export const SEALED_FIELDS = Object.freeze([
  "id", "created_by", "deliver_to", "business_name", "number_e164", "goal", "limits", "shareable",
  "language", "notes", "allow_cloud", "run_after", "plan_hash", "approved_at", "approved_by_session",
  // Review round 2 (I2): who the assistant says it calls for, and the voice endpoint (provider id,
  // base URL, model) the call uses, as the approval page showed them. The endpoint's key is never
  // in crow.db: the ledger keeps its keyed fingerprint (`k`) instead.
  "approval_context",
]);

const LEDGER_VERSION = 1;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_SUPPRESSED = 10000;
const KEEP_SPENT_MS = 3 * 24 * 3600 * 1000;   // used/revoked entries and dial records
const LOCK_STALE_MS = 30 * 1000;
const DIAL_REDEEM_MS = 30 * 60 * 1000;        // a runner redeems its start token within this
// Review round 3: an approval is not open-ended. The approve route refuses a time more than 30 days
// out (plan.js RUN_AFTER_MAX_DAYS); an approval older than this no longer verifies and is pruned.
export const APPROVAL_MAX_AGE_MS = 31 * 24 * 3600 * 1000;

export class PhoneLedgerError extends Error {
  constructor(code, message) { super(message); this.name = "PhoneLedgerError"; this.code = code; }
}

/*
 * THE LEDGER LOCK (review rounds 2 and 3). TODO: switch to servers/shared/secrets-file-lock.js once
 * that shared helper (#204) is on main; this is the same scheme, kept local until then.
 *   - CREATE: the lock body ({pid, at, token}) is written to a private temp file and published with
 *     link(), which fails if a lock exists, so a lock file is never seen half-written.
 *   - BUSY: never slept on (M6). A held lock fails at once with PHONE_LEDGER_BUSY; the dispatcher
 *     hands its call back for the next tick and a route answers 503.
 *   - STALE: a holder whose pid is gone (same host) is stale at once; a live holder only once the
 *     lock is older than LOCK_STALE_MS (every critical section here is a few synchronous file
 *     operations). Before a stale lock is removed it is read a second time and must be the same
 *     inode with the same bytes (M5), so a lock another process just re-created is never removed.
 *   - RELEASE: only the holder's own token removes it.
 */
function lockSnapshot(lock) {
  let fd;
  try { fd = openSync(lock, fsc.O_RDONLY | fsc.O_NOFOLLOW); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 4096) return { ino: st.ino, dev: st.dev, mtimeMs: st.mtimeMs, bytes: "", body: null };
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
    const text = buf.subarray(0, off).toString("utf8");
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { ino: st.ino, dev: st.dev, mtimeMs: st.mtimeMs, bytes: text, body: body && typeof body === "object" ? body : null };
  } finally { closeSync(fd); }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; }
}

function lockIsStale(snap) {
  if (Date.now() - snap.mtimeMs > LOCK_STALE_MS) return true;
  const pid = snap.body && snap.body.pid;
  return Number.isInteger(pid) && !pidAlive(pid);
}

function acquireLock(lock, path) {
  const token = randomBytes(16).toString("hex");
  const body = JSON.stringify({ pid: process.pid, at: Date.now(), token });
  for (let i = 0; i < 3; i++) {
    const tmp = `${lock}.${process.pid}.${token}.tmp`;
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(tmp, lock); return token; }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    finally { try { unlinkSync(tmp); } catch { /* gone */ } }
    const a = lockSnapshot(lock);
    if (!a) continue;                       // released between the link and the look
    if (!lockIsStale(a)) break;
    const b = lockSnapshot(lock);
    let c = null;
    try { c = lstatSync(lock); } catch { continue; }
    if (!b || b.ino !== a.ino || b.dev !== a.dev || b.bytes !== a.bytes || b.mtimeMs !== a.mtimeMs || c.ino !== a.ino || c.dev !== a.dev) continue;
    try { unlinkSync(lock); } catch { /* raced */ }
  }
  throw new PhoneLedgerError("PHONE_LEDGER_BUSY", `phone approval ledger ${path} is in use; try again`);
}

function releaseLock(lock, token) {
  const snap = lockSnapshot(lock);
  if (snap && snap.body && snap.body.token === token) { try { unlinkSync(lock); } catch { /* gone */ } }
}

/** The canonical MAC input of one approval (hydrated call fields + generation + epoch). */
export function canonicalApproval(call, generation, epoch) {
  const doc = { epoch: String(epoch), generation };
  for (const k of SEALED_FIELDS) doc[k] = call?.[k] === undefined ? null : call[k];
  return canonicalJson(doc);
}

export function createPhoneApprovals(opts = {}) {
  const keyOpts = opts.crowHome ? { crowHome: opts.crowHome } : (opts.path ? { path: opts.path } : {});
  const ledgerPath = () => opts.ledgerPath || join(dirname(tokenMacKeyPath(keyOpts)), PHONE_LEDGER_FILE);
  const now = () => (typeof opts.now === "function" ? opts.now() : Date.now());
  const maxSuppressed = Number.isInteger(opts.maxSuppressed) && opts.maxSuppressed > 0 ? opts.maxSuppressed : MAX_SUPPRESSED;

  /** null when absent; throws PhoneLedgerError when present but unusable (never "empty"). */
  function read() {
    const path = ledgerPath();
    let fd;
    try { fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW); }
    catch (e) {
      if (e.code === "ENOENT") return null;
      throw new PhoneLedgerError("PHONE_LEDGER_UNREADABLE", `phone approval ledger ${path} could not be opened: ${e.code || e.message}`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new PhoneLedgerError("PHONE_LEDGER_UNREADABLE", `phone approval ledger ${path} is not a regular file`);
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PhoneLedgerError("PHONE_LEDGER_UNREADABLE", `phone approval ledger ${path} is not this user's`);
      if (st.mode & 0o077) throw new PhoneLedgerError("PHONE_LEDGER_UNREADABLE", `phone approval ledger ${path} is readable by others`);
      if (st.size > MAX_BYTES) throw new PhoneLedgerError("PHONE_LEDGER_UNREADABLE", `phone approval ledger ${path} is too large`);
      const buf = Buffer.alloc(st.size);
      let off = 0;
      while (off < st.size) { const n = readSync(fd, buf, off, st.size - off, off); if (!n) break; off += n; }
      let j;
      try { j = JSON.parse(buf.subarray(0, off).toString("utf8")); } catch { j = null; }
      const ok = j && typeof j === "object" && j.v === LEDGER_VERSION && typeof j.epoch === "string" && j.epoch
        && typeof j.pepper === "string" && j.pepper && Number.isInteger(j.next) && j.next >= 1
        && j.calls && typeof j.calls === "object" && !Array.isArray(j.calls) && Array.isArray(j.dials) && Array.isArray(j.suppressed);
      if (!ok) throw new PhoneLedgerError("PHONE_LEDGER_CORRUPT", `phone approval ledger ${path} is corrupt; every approval is refused until the owner restores or removes it`);
      return j;
    } finally { closeSync(fd); }
  }

  function write(state) {
    const path = ledgerPath();
    ensureSecretsDir(dirname(path));
    const t = now();
    state.dials = state.dials.filter((d) => d && Number.isFinite(d.at) && t - d.at < KEEP_SPENT_MS);
    for (const [id, e] of Object.entries(state.calls)) {
      if (e.state !== "approved" && t - (e.at || 0) > KEEP_SPENT_MS) delete state.calls[id];
      else if (e.state === "approved" && t - (e.at || 0) > APPROVAL_MAX_AGE_MS) delete state.calls[id];
    }
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const fd = openSync(tmp, "wx", 0o600);
    try { writeSync(fd, JSON.stringify(state) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
    try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
    try { const dfd = openSync(dirname(path), "r"); fsyncSync(dfd); closeSync(dfd); } catch { /* best effort */ }
  }

  /** A synchronous read-modify-write under a cross-process lock (acquireLock). `fn` returns the result;
   *  it sets `dirty` on the state it changed. A missing ledger is created only when `create`. */
  function withLedger(fn, { create = false } = {}) {
    const path = ledgerPath();
    ensureSecretsDir(dirname(path));
    const lock = `${path}.lock`;
    const token = acquireLock(lock, path);
    try {
      let st = read();
      if (!st) {
        if (!create) return fn(null);
        st = { v: LEDGER_VERSION, epoch: randomBytes(16).toString("hex"), pepper: randomBytes(32).toString("hex"), next: 1,
          daily_cap: null, calls: {}, dials: [], suppressed: [], dirty: true };
      }
      const out = fn(st);
      if (st.dirty) { delete st.dirty; write(st); }
      return out;
    } finally {
      releaseLock(lock, token);
    }
  }

  // The voice endpoint's key, as a keyed fingerprint (never the key itself, never in crow.db).
  const keyHash = (st, key) => createHmac("sha256", Buffer.from(st.pepper, "hex")).update("voice-key\0" + String(key ?? "")).digest("hex");
  const numHash = (st, e164) => createHmac("sha256", Buffer.from(st.pepper, "hex")).update("phone-number\0" + String(e164)).digest("hex");

  function addHash(st, n) {
    if (st.suppressed.includes(n)) return true;
    if (st.suppressed.length >= maxSuppressed) {
      if (st.suppressed_full !== true) { st.suppressed_full = true; st.dirty = true; }
      return false;
    }
    st.suppressed.push(n); st.dirty = true;
    return true;
  }

  function macFor(call, g, epoch) { return macToken(PHONE_APPROVAL_FAMILY, canonicalApproval(call, g, epoch), keyOpts); }

  function checkMac(st, call, entry) {
    if (typeof call?.approval_mac !== "string" || !call.approval_mac) return { ok: false, reason: "no-seal" };
    if (entry.state === "approved" && now() - (entry.at || 0) > APPROVAL_MAX_AGE_MS) return { ok: false, reason: "expired" };
    if (call.approval_generation !== entry.g) return { ok: false, reason: "generation" };
    let v;
    try { v = verifyMacValue(PHONE_APPROVAL_FAMILY, canonicalApproval(call, entry.g, st.epoch), call.approval_mac, keyOpts); }
    catch { return { ok: false, reason: "mac" }; }
    return v.ok ? { ok: true } : { ok: false, reason: v.reason || (v.form === "foreign" ? "foreign-key" : "mac") };
  }

  /** Read-only check for a call about to be dialled. Never throws. */
  function inspect(call, wantState) {
    try {
      const st = read();
      if (!st) return { ok: false, reason: "no-ledger" };
      const entry = st.calls[String(call?.id)];
      if (!entry || entry.state !== wantState) return { ok: false, reason: entry ? `state-${entry.state}` : "no-approval" };
      return { ...checkMac(st, call, entry), entry, st };
    } catch (e) { return { ok: false, reason: e.code || "ledger-error" }; }
  }

  return {
    ledgerPath,

    /**
     * Called by store.approveCall with the hydrated values it is about to write (approved_at
     * included). Plans a fresh generation (written before the row statement, never lowered) and
     * returns the MAC; `commit()` after the row UPDATE landed marks the call "approved" at that
     * generation, `abandon()` after a 0-row UPDATE leaves it unapproved. Throws when the key or the
     * ledger is unusable: an approval nothing could verify is not an approval.
     */
    sealApproval(fields, { voiceKey } = {}) {
      const id = String(fields?.id || "");
      if (!id) throw new PhoneLedgerError("PHONE_SEAL_BAD_INPUT", "an approval needs a call id");
      const { g, epoch } = withLedger((st) => {
        const g0 = st.next; st.next = g0 + 1; st.dirty = true;
        return { g: g0, epoch: st.epoch };
      }, { create: true });
      const approval_mac = macFor(fields, g, epoch);
      return {
        approval_mac, approval_generation: g,
        commit: () => withLedger((st) => {
          if (!st || st.epoch !== epoch) throw new PhoneLedgerError("PHONE_LEDGER_CHANGED", "the phone approval ledger changed during the approval");
          const cur = st.calls[id];
          if (cur && cur.g > g) return false; // a later approval already won
          st.calls[id] = { g, state: "approved", at: now(), k: keyHash(st, voiceKey) }; st.dirty = true;
          return true;
        }),
        abandon: () => withLedger((st) => {
          const cur = st?.calls[id];
          if (cur && cur.g === g && cur.state === "approved") { cur.state = "revoked"; cur.at = now(); st.dirty = true; }
          return true;
        }),
      };
    },

    /** Does this (claimed) call carry the owner's approval, outstanding and unspent? */
    verify(call) {
      const r = inspect(call, "approved");
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    },

    /**
     * One approval is one call: atomically re-verify and move the entry "approved" → "used".
     * False when another claim already spent it or the seal no longer verifies.
     */
    consume(call) {
      try {
        return withLedger((st) => {
          if (!st) return false;
          const entry = st.calls[String(call?.id)];
          if (!entry || entry.state !== "approved" || !checkMac(st, call, entry).ok) return false;
          // The number that is dialled (the verified object's), kept for the do-not-call: the
          // row's number_e164 is bot-writable once the call is live (review round 1).
          entry.state = "used"; entry.at = now(); entry.n = numHash(st, call.number_e164); st.dirty = true;
          return true;
        });
      } catch { return false; }
    },

    /**
     * I4 (review round 2): ONE locked step for a claimed call. It spends the approval (one approval
     * is one call, whatever happens next), then refuses on the caller's own block (`blocked`: the
     * number policy and crow.db's extra suppressions), the ledger's do-not-call list, a full list,
     * the daily cap (min of the owner's and `dbCap`; dials counted as max of the ledger's and
     * `dbToday`) and the 10-minute rule (the ledger's dials or `dbRecent`), and records the dial —
     * all under the same lock, so two dispatchers on one ledger can never both pass the cap.
     * Returns {ok:true} or {ok:false, code, message}; code "busy" means nothing changed (the lock
     * was held) and the call may be tried on the next tick.
     */
    consumeAndRecord(call, { blocked = null, dbCap = null, dbToday = 0, dbRecent = false, noModel = false } = {}) {
      try {
        return withLedger((st) => {
          if (!st) return { ok: false, code: "spent", message: "spent" };
          const entry = st.calls[String(call?.id)];
          if (!entry || entry.state !== "approved" || !checkMac(st, call, entry).ok) return { ok: false, code: "spent", message: "spent" };
          const n = numHash(st, call.number_e164);
          entry.state = "used"; entry.at = now(); entry.n = n; st.dirty = true;
          if (blocked) return { ok: false, code: "blocked", message: String(blocked) };
          if (noModel) return { ok: false, code: "no_model", message: "no model allowed for this call (enable a local model, or allow cloud on approval)" };
          if (st.suppressed.includes(n)) return { ok: false, code: "suppressed", message: "number blocked: suppressed" };
          if (st.suppressed_full === true) return { ok: false, code: "list_full", message: "the do-not-call list is full, so no calls are placed until it is cleared" };
          const owner = Number.isInteger(st.daily_cap) ? st.daily_cap : 10;
          const cap = Math.min(owner, Number.isFinite(dbCap) ? Math.max(1, Math.min(50, Math.floor(dbCap))) : owner);
          const d = new Date(now()); const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
          const today = Math.max(st.dials.filter((x) => x.at >= start).length, Number(dbToday) || 0);
          if (today >= cap) return { ok: false, code: "cap", message: "daily call cap reached" };
          const since = now() - 10 * 60 * 1000;
          if (dbRecent || st.dials.some((x) => x.n === n && x.at > since)) return { ok: false, code: "repeat", message: "called this number less than 10 minutes ago" };
          st.dials.push({ at: now(), n });
          return { ok: true };
        });
      } catch (e) {
        if (e && e.code === "PHONE_LEDGER_BUSY") return { ok: false, code: "busy", message: "the phone approval ledger is in use" };
        return { ok: false, code: "ledger", message: "phone approval ledger unavailable" };
      }
    },

    /** I2: the voice endpoint's key at dial time is the one the approval was sealed with. */
    voiceKeyMatches(call, key) {
      try {
        const st = read();
        const e = st?.calls[String(call?.id)];
        return !!e && typeof e.k === "string" && e.k === keyHash(st, key);
      } catch { return false; }
    },

    /** The runner's redemption: the call's seal still verifies and the dispatcher dialled it recently. */
    verifyDialled(call) {
      const r = inspect(call, "used");
      if (!r.ok) return false;
      return now() - (r.entry.at || 0) < DIAL_REDEEM_MS;
    },

    /** The owner rejected or edited the call, or its bot cancelled it: any approval it carried is
     *  void. THROWS when the ledger cannot be written (review round 2, I3): callers revoke BEFORE
     *  they change the row, so a failed revoke leaves the call as it was instead of a cancelled row
     *  whose approval a bot could flip back to life. */
    revoke(id) {
      return withLedger((st) => {
        const e = st?.calls[String(id)];
        if (e && e.state === "approved") { e.state = "revoked"; e.at = now(); st.dirty = true; }
        return true;
      });
    },

    /** A dial attempt (counted by the cap and the repeat rule whatever crow.db says later). */
    recordDial(call) {
      return withLedger((st) => { st.dials.push({ at: now(), n: numHash(st, call.number_e164) }); st.dirty = true; return true; }, { create: true });
    },

    /** Dial attempts since 00:00 UTC (the day the old crow.db count used). */
    dialsToday() {
      const st = read();
      if (!st) return 0;
      const d = new Date(now()); const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      return st.dials.filter((x) => x.at >= start).length;
    },

    recentDialTo(e164, minutes = 10) {
      const st = read();
      if (!st) return false;
      const n = numHash(st, e164), since = now() - minutes * 60 * 1000;
      return st.dials.some((x) => x.n === n && x.at > since);
    },

    /** Add a number. A FULL list never drops one silently: it is marked full (every dial is then
     *  refused, see suppressionFull) and false is returned. */
    addSuppressed(e164) {
      return withLedger((st) => addHash(st, numHash(st, e164)), { create: true });
    },

    /** The business asked not to be called again: suppress the number THIS call dialled (recorded
     *  by consume from the verified row), never the row's current number_e164. */
    suppressDialled(callId) {
      return withLedger((st) => {
        const n = st?.calls[String(callId)]?.n;
        if (!n) return false;
        return addHash(st, n);
      });
    },

    /** True once a suppression could not be recorded for lack of room: dials are refused until
     *  the owner clears the list. */
    suppressionFull() {
      const st = read();
      return !!st && st.suppressed_full === true;
    },

    /** M8, owner only (scripts/cli/phone-dnc.mjs): clear the "full" mark. Every recorded number
     *  stays on the list; a later suppression that finds no room marks it full again. */
    clearSuppressionFull() {
      return withLedger((st) => { if (st && st.suppressed_full) { delete st.suppressed_full; st.dirty = true; } return true; });
    },

    /** M8, owner only: take one number off the do-not-call list (makes room on a full list). */
    removeSuppressed(e164) {
      return withLedger((st) => {
        if (!st) return false;
        const n = numHash(st, e164), i = st.suppressed.indexOf(n);
        if (i < 0) return false;
        st.suppressed.splice(i, 1); st.dirty = true;
        return true;
      });
    },

    /** M8: how many numbers are on the list, and whether it is marked full. */
    suppressionStatus() {
      const st = read();
      return { count: st ? st.suppressed.length : 0, max: maxSuppressed, full: !!st && st.suppressed_full === true };
    },

    isSuppressed(e164) {
      const st = read();
      return !!st && st.suppressed.includes(numHash(st, e164));
    },

    /** The owner's cap (the settings route only); the dispatcher uses min(this, the crow.db value). */
    setDailyCap(n) {
      const v = Math.max(1, Math.min(50, Math.floor(Number(n)) || 10));
      return withLedger((st) => { st.daily_cap = v; st.dirty = true; return v; }, { create: true });
    },

    /** The owner's saved cap, else the product default (10). */
    ownerDailyCap() {
      const st = read();
      return st && Number.isInteger(st.daily_cap) ? st.daily_cap : 10;
    },
  };
}
