/**
 * The gateway-held TRANSITION COUNTER for queued changes (queue stopgap, round 6): one generation number per
 * `workspace_pending_changes` row, kept OUTSIDE crow.db.
 *
 * Why. Rounds 1–5 seal a row's columns (the enqueue seal) and the state it carries afterwards (the state seal), and
 * record the ids that ENDED (queue/terminal.js). The last gap was a row that LEFT `pending` without ending: a
 * `claimed_live` row (the editor may already have applied it), an `applying_close` one, or an `unknown_after_claim`.
 * A bot with crow.db write access could put such a row back to EXACTLY the shape the INSERT wrote — `state` pending,
 * every post-enqueue column at its insert value, `state_seal` NULL — and `verifyRow`'s "no state seal and exactly as
 * enqueued" branch accepted it, so the change was offered and applied a SECOND time. Ending ids do not help (the row
 * never ended), and a state seal written at enqueue does not help either: the bot can copy that first, validly sealed
 * state back (a replay of an EARLIER VALID state).
 *
 * The counter is the fact a replay cannot rewind, because the bot can never write it:
 *
 *   <CROW_HOME>/secrets/workspace-queue-generations.json — mode 0600 in the 0700 `secrets` directory, which a
 *                                                         contained bot's sandbox is never bound.
 *
 * A row starts at generation 0 at enqueue (no entry is needed) and EVERY key-holder transition (every
 * verify-then-reseal write site: queue/store.js `cas`, `sealColumns`, `markVerified`, `claimUndo`, `releaseUndo`,
 * `recoverStranded`, `setPath`, `expireRow` and `refuseRow`) takes the row's NEXT generation and writes it INSIDE the
 * state seal (queue/seal.js: label `state-v3`, `<generation>:<hmac>`). `verifyRow` therefore always requires a state
 * seal, and the sealed generation must EQUAL this record's current one — so a seal that is BEHIND the record (a bot's
 * rolled-back copy of an earlier state) or AHEAD of it (a crashed transition, see below) is refused. There is
 * deliberately no "stored + 1 is also acceptable" recovery: that would reopen the rewind this file exists to close.
 *
 * ROUND 7 (round 6's known limit) — ONE committed transition. Round 6 bumped the record BEFORE the row UPDATE, which
 * left a window two writers could fall into: A took generation 1 (record → 1) and B took 2 (record → 2), A's UPDATE
 * landed — sealed at 1 — and B's UPDATE was a no-op, so the record said 2 while the OWNER's genuine row was sealed at
 * 1, and that row was refused `failed: unsealed`. A race must never drop a real change, so the two halves are ONE step
 * now, `withGenerationBump(id, fn)`: it holds the lock, reads the current generation g, calls `fn(g + 1)` — the caller
 * computes its state seal at g+1 and runs its ONE row UPDATE, pinning the seals it verified, exactly as before — and
 * then judges what that UPDATE reported:
 *
 *   - exactly one row changed → g+1 is written to the record (atomically), then the lock is released: COMMITTED;
 *   - no row changed (a lost CAS, a pinned seal that moved) → NOTHING is written: the generation stays g, so the row
 *     that did move is the only one this record describes and it verifies as usual;
 *   - `fn` throws → nothing is written and the error is rethrown (the lock is still released).
 *
 * A crash AFTER a successful UPDATE and BEFORE the record write leaves the row's seal at g+1 and the record at g. That
 * mismatch is refused, and the refusal ends visibly: `refuseRow` moves the row to `failed` (reason `unsealed`) through
 * the queue's normal path, with the usual failed-change bell (notify.js REASONS) and one log line — never a silently
 * stuck row. That is the accepted, visible failure, and it stays: the record is never written FIRST, and there is no
 * "the seal is one ahead, that is fine" acceptance (it would reopen the rewind).
 *
 * ORDER MATTERS (item 7 of the owner's decision): `verifyRow` runs the AGE rule (the sealed `created_at`) BEFORE it
 * consults this record, so a pruned entry — which reads as generation 0 — can never re-accept an old row. Because
 * `created_at` is inside the enqueue seal and a row is always created BEFORE its last bump, an entry pruned at
 * retention + 1 day can only belong to a row that is already past the queue's retention: the age rule answers
 * `aged` (the queue's ordinary `expired` end state) first. KNOWN LIMIT, same shape as the terminal record's: a row
 * whose generation entry was pruned has no generation to compare, and it is refused unless the age rule already
 * ended it.
 *
 * ROUND 8 (security review of round 7) — two ways the ONE committed step could still lose a real transition:
 *
 *   F1  the generation was compared OUTSIDE the lock (`verifyRow`), so a row that verified at g could still be written
 *       after another writer legitimately moved it to g+1 — its pinned seals matching a bot's copy of that same old
 *       state exactly, its UPDATE landing on top, and its own generation (g+2) making the replayed state verifiable
 *       again. `withGenerationBump` now takes `expectedGeneration` (the generation sealed in the row the caller
 *       verified) and compares it with the record's current generation UNDER THE LOCK: ahead of the expectation, it
 *       calls nothing and writes nothing, and the caller treats that exactly like a lost CAS.
 *   F2  a section that outlived `LOCK_STALE_MS` had its lock taken over, and both writers then wrote the WHOLE record
 *       from their own earlier read, so one could roll another row's generation BACK (which makes an older seal valid
 *       again). The write now re-reads the record and changes only this row's entry (plus the prune); a section whose
 *       lock file is no longer the inode its own descriptor was opened on writes NOTHING (the row UPDATE has already
 *       landed there, so that ends as the accepted, visible crash shape); the release only removes this writer's own
 *       lock; and the stale window is 120 s — four times crow.db's 30 s `busy_timeout`, the longest a live section can
 *       wait — so a live section is never mistaken for a dead writer.
 *
 * Writes are serialised ACROSS PROCESSES, because more than one process holds the queue key: the queue worker runs
 * in the gateway, while enqueue, undo and the other writes can run in the Workspace MCP child. A read-bump-write
 * holds `<file>.lock`, created `O_EXCL` 0600 in the same directory, retried briefly, with an abandoned lock taken
 * over after a generous timeout (the same rule as servers/shared/bot-def-mac.js's generations lock, kept small and
 * self-contained here). For the counter primitive on its own (`bumpGeneration`) the critical section is SYNCHRONOUS (no
 * await inside), so two callers can never interleave it; for a whole transition (`withGenerationBump`, whose section
 * contains ONE row UPDATE and the record write) two callers in one process are serialised by a promise chain BEFORE the
 * file lock is attempted, and the lock's retry sleep is a real one, so the event loop — and the UPDATE in flight in the
 * process that holds the lock — keeps running. What runs inside the lock is bounded on purpose: the record read, that
 * one SQLite UPDATE (and, at the two refusal sites, the terminal-record note that must sit between the counter and the
 * UPDATE) and the record write. Never a network call, a tool run or a file read of anything else. The record is
 * rewritten ATOMICALLY (temp file in the same directory, fsync, rename), and an unreadable or corrupt record is NEVER
 * treated as empty: every claim and apply is refused, fail closed, with one log line.
 *
 * Deliberately self-contained (no import of seal.js): a bundle `server/` file may not import
 * servers/sharing/identity.js or secret-box.js (tests/bot-seed-import-guard.test.js), servers/shared/token-mac.js is
 * host-only for the same reason, and a circular import between the key's reader and this file would be a trap.
 * `crowHome` repeats seal.js's rule on purpose.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

/** The record's file name inside `<CROW_HOME>/secrets`. */
export const GENERATION_FILE = "workspace-queue-generations.json";
/** The record's shape version; anything else is refused (fail closed) rather than guessed at. */
export const GENERATION_VERSION = 1;
/**
 * The queue's row retention (store.js EXPIRY_MS, 7 days) plus one day — the SAME point the terminal record prunes at
 * (terminal.js TERMINAL_RETENTION_MS). An entry may only leave once every row it could still describe is past the
 * queue's retention, and `verifyRow` checks the age BEFORE it reads this record, so a pruned entry can never
 * re-accept an old row. A test pins the two constants to each other.
 */
export const GENERATION_RETENTION_MS = 8 * 86400e3;
/** A record bigger than this is not a record this queue wrote: refuse it rather than parse it. */
const MAX_BYTES = 4 * 1024 * 1024;
/** The queue's change-id shape (store.js CHANGE_ID_RE; repeated here to keep this file import-free). */
const ID_RE = /^pc_[0-9a-z]{6,40}$/;
/** A lock another writer still holds is retried this briefly (× LOCK_SLEEP_MS), then the bump fails closed. */
const LOCK_ATTEMPTS = 400;
const LOCK_SLEEP_MS = 5;
/**
 * A lock older than this belongs to a writer that died: it is taken over, never waited on forever.
 *
 * F2(c) — the window has to be LONGER than anything a live critical section can wait on, or a slow section loses its
 * lock to a taker while it is still working (and both then write the record, which is how a takeover rolls another
 * row's generation back). The slowest thing inside the lock is the caller's ONE row UPDATE, and crow.db's client sets
 * `busy_timeout = 30000` (servers/db.js, `createDbClient`) — so a live section can sit for up to 30 s in SQLite alone,
 * plus the record read and the atomic record write. 120 s is FOUR TIMES that busy timeout: a live section is never
 * mistaken for a dead writer, while an abandoned lock is still taken over by the first writer that arrives after the
 * window (see `takeOverStaleLock`).
 */
export const LOCK_STALE_MS = 120 * 1000;

/** The Crow home this process uses (the same rule as config.js and queue/seal.js). */
export const crowHome = () => process.env.CROW_HOME || join(homedir(), ".crow");
/** `<CROW_HOME>/secrets/workspace-queue-generations.json`. */
export const generationRecordPath = (home = crowHome()) => join(String(home), "secrets", GENERATION_FILE);
/** The cross-process lock the read-bump-write holds. */
export const generationLockPath = (home = crowHome()) => `${generationRecordPath(home)}.lock`;

const ownerOnly = (st) => (typeof process.getuid === "function" ? Number(st.uid) === process.getuid() : true) && (Number(st.mode) & 0o077) === 0;

/**
 * The 0700 `secrets` directory, or the reason it will not be trusted. Never created or repaired here: a directory
 * another principal can read (or that was swapped for a symlink) makes the record inside it untrustworthy however the
 * record itself looks.
 */
function secretsDirTrust(home) {
  const dir = dirname(generationRecordPath(home));
  let st;
  try { st = lstatSync(dir); } catch (e) { return { ok: false, reason: e?.code === "ENOENT" ? "its secrets directory is missing" : `its secrets directory cannot be examined (${e?.code || "read error"})` }; }
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) return { ok: false, reason: "its secrets directory is a symbolic link" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { ok: false, reason: "its secrets directory is not a directory" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { ok: false, reason: "its secrets directory is not owned by this user" };
  const mode = Number(st.mode) & 0o777;
  if (mode !== 0o700) return { ok: false, reason: `its secrets directory is not owner-only (mode ${mode.toString(8)})` };
  return { ok: true, reason: null };
}

/** One log line per distinct reason per process (a closed queue is refused on every tick — say it once). */
const warned = new Set();
function warnOnce(reason) {
  if (warned.has(reason)) return;
  warned.add(reason);
  console.warn(`[workspace-queue] generation record: refused (${reason}); every queued change is refused until it is fixed`);
}

/** {version, entries:{id:{generation, at}}} or the reason it is not that shape. */
function parseRecord(text) {
  let v;
  try { v = JSON.parse(text); } catch { return { ok: false, reason: "it is not valid JSON" }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "it is not a JSON object" };
  if (Number(v.version) !== GENERATION_VERSION) return { ok: false, reason: "it is not a record this queue wrote (version)" };
  if (!v.entries || typeof v.entries !== "object" || Array.isArray(v.entries)) return { ok: false, reason: "it has no entries map" };
  const generations = {};
  for (const [id, e] of Object.entries(v.entries)) {
    if (!ID_RE.test(id)) return { ok: false, reason: "an entry key is not a change id" };
    if (!e || typeof e !== "object" || Array.isArray(e)) return { ok: false, reason: "an entry is not an object" };
    const generation = Number(e.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) return { ok: false, reason: "an entry has no valid generation" };
    if (!Number.isFinite(Number(e.at))) return { ok: false, reason: "an entry has no timestamp" };
    generations[id] = { generation, at: Number(e.at) };
  }
  return { ok: true, generations };
}

/**
 * The record as stored: {ok:true, generations} | {ok:false, reason}. Never "empty" for a record it cannot trust.
 * NO CACHE on purpose (the terminal record caches by file identity): a generation that is one bump stale would ACCEPT
 * the row an in-flight transition just superseded, which is the one mistake this record exists to prevent. The
 * record is small and the queue is small; every judgement re-reads it.
 */
function readRecordFile(home) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  let fd;
  try { fd = openSync(generationRecordPath(home), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (e) {
    if (e?.code === "ENOENT") return { ok: false, reason: "it is missing" }; // the gateway creates it at boot
    return { ok: false, reason: e?.code === "ELOOP" ? "it is a symbolic link" : `it cannot be opened (${e?.code || "read error"})` };
  }
  try {
    const st = fstatSync(fd);
    if (typeof st.isFile !== "function" || !st.isFile()) return { ok: false, reason: "it is not a regular file" };
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { ok: false, reason: "it is not owned by this user" };
    if (!ownerOnly(st)) return { ok: false, reason: `it is readable by other users (mode ${(Number(st.mode) & 0o777).toString(8)})` };
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0 || size > MAX_BYTES) return { ok: false, reason: "it is too large" };
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, off); if (n <= 0) break; off += n; }
    if (off !== size) return { ok: false, reason: "it could not be read in full" };
    return parseRecord(buf.toString("utf8"));
  } finally { try { closeSync(fd); } catch { /* already closed */ } }
}

/** Replace the record atomically (temp file in the same 0700 directory, fsync, rename). */
function writeRecord(home, generations) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const path = generationRecordPath(home);
  const entries = Object.fromEntries(Object.entries(generations).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const tmp = join(dirname(path), `.${GENERATION_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600); // whatever the umask said
    writeSync(fd, JSON.stringify({ version: GENERATION_VERSION, entries }));
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(tmp, path);
    return { ok: true, reason: null };
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    try { unlinkSync(tmp); } catch { /* never created, or already gone */ }
    return { ok: false, reason: `it cannot be written (${e?.code || "write error"})` };
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * F2(b): is the lock file this section holds STILL the one this writer created? A takeover (`takeOverStaleLock`) unlinks
 * the abandoned path and the taker creates its own file, so a section that outlived the stale window finds a DIFFERENT
 * file at the path than the one its own descriptor was opened on. Comparing the descriptor's `dev`+`ino` with the
 * path's is what tells it so — and it is also what keeps the release honest: a section that lost its lock must not delete
 * the taker's file (a third writer could then enter while the taker is still writing: the same lost update).
 */
function lockStillHeld(own, lockPath) {
  if (!own) return false;
  try {
    const now = lstatSync(lockPath);
    return Number(now.dev) === Number(own.dev) && Number(now.ino) === Number(own.ino);
  } catch { return false; }
}

/** The identity of the lock this section created: taken from its own descriptor, so it cannot be another writer's. */
function lockIdentity(fd) {
  try { return fstatSync(fd); } catch { return null; }
}

/**
 * Take over a lock a crashed writer abandoned, without letting two takers both win: the stale lock is RENAMED aside
 * first and the renamed inode compared with the one judged stale, so two takers may both rename but only the one
 * whose renamed inode IS the stale lock proceeds. Same rule as servers/shared/bot-def-mac.js (and token-mac.js).
 */
function takeOverStaleLock(lockPath) {
  let stale;
  try { stale = lstatSync(lockPath); } catch { return false; }
  if (typeof stale.isFile !== "function" || !stale.isFile()) return false;
  if (Date.now() - stale.mtimeMs <= LOCK_STALE_MS) return false;
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try { renameSync(lockPath, aside); } catch { return false; }
  let moved;
  try { moved = lstatSync(aside); } catch { return false; }
  if (moved.ino !== stale.ino || moved.dev !== stale.dev) {
    // a lock that is not the one judged stale was moved: put it back (link never clobbers a path) and give up
    try { linkSync(aside, lockPath); } catch { /* the path is occupied again: superseded */ }
    try { unlinkSync(aside); } catch { /* already gone */ }
    return false;
  }
  try { unlinkSync(aside); } catch { /* another taker was faster: the O_EXCL retry decides */ }
  return true;
}

/**
 * Run `fn` holding the record's cross-process lock. The critical section MUST stay synchronous (no await), which is
 * also what serialises two callers inside ONE process: the event loop cannot switch between them. The retry sleep is
 * synchronous too (the same recipe as servers/shared/bot-def-mac.js), so a bump never has to be replayed: it either
 * holds the lock for the few milliseconds a read-bump-write takes, or fails closed after the retry window.
 */
function withFileLock(home, fn) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const lockPath = generationLockPath(home);
  let fd = null;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try { fd = openSync(lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); break; }
    catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, reason: `it cannot be locked (${e?.code || "lock error"})` };
      if (takeOverStaleLock(lockPath)) continue; // the abandoned lock is gone: try O_EXCL at once
      sleepSync(LOCK_SLEEP_MS);
    }
  }
  if (fd === null) return { ok: false, reason: "it is locked by another writer" };
  const own = lockIdentity(fd); // taken from the open descriptor: this is the only inode this section may write behind
  const held = { stillMine: () => lockStillHeld(own, lockPath) };
  try {
    try { writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } catch { /* the O_EXCL file IS the lock */ }
    return fn(held);
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    if (held.stillMine()) { try { unlinkSync(lockPath); } catch { /* already gone */ } } // never another writer's lock
  }
}

/** One promise chain per process: two transitions in ONE process take turns instead of racing for the same lock. */
let inProcessTail = Promise.resolve();
function serialised(fn) {
  const run = inProcessTail.then(fn, fn);
  inProcessTail = run.then(() => undefined, () => undefined); // a rejection is the caller's, never the next one's
  return run;
}
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * `withFileLock` for a critical section that awaits (the row UPDATE): same O_EXCL lock, same stale-lock takeover,
 * same fail-closed answer — the retry sleep is a real timer instead of a blocking one, so the process holding the lock
 * can finish its UPDATE. The caller is the one that must keep the section short (see the header).
 */
async function withFileLockAsync(home, fn) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const lockPath = generationLockPath(home);
  let fd = null;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try { fd = openSync(lockPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); break; }
    catch (e) {
      if (e?.code !== "EEXIST") return { ok: false, reason: `it cannot be locked (${e?.code || "lock error"})` };
      if (takeOverStaleLock(lockPath)) continue; // the abandoned lock is gone: try O_EXCL at once
      await sleep(LOCK_SLEEP_MS);
    }
  }
  if (fd === null) return { ok: false, reason: "it is locked by another writer" };
  const own = lockIdentity(fd); // taken from the open descriptor: this is the only inode this section may write behind
  const held = { stillMine: () => lockStillHeld(own, lockPath) };
  try {
    try { writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } catch { /* the O_EXCL file IS the lock */ }
    return await fn(held);
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
    if (held.stillMine()) { try { unlinkSync(lockPath); } catch { /* already gone */ } } // never another writer's lock
  }
}

/**
 * The record as this process may read it: {ok, reason, generations}. A record it cannot read safely is refused
 * (ok:false) — callers must then refuse to claim and to apply. One log line per reason per process.
 */
export function readGenerationRecord(home = crowHome()) {
  const r = readRecordFile(home);
  if (!r.ok) { warnOnce(r.reason); return { ok: false, reason: r.reason, generations: {} }; }
  return { ok: true, reason: null, generations: r.generations };
}

/**
 * This row's current generation, or `null` when the record cannot be read safely (the caller must then REFUSE).
 * A missing entry is generation 0 — the state a row is in from enqueue until its first transition.
 */
export function generationOf(id, home = crowHome()) {
  const rec = readGenerationRecord(home);
  if (!rec.ok) return null;
  const entry = rec.generations[String(id)];
  return entry ? entry.generation : 0;
}

/**
 * Keep only the entries a row could still be judged by: an entry may leave once every row it can describe is past the
 * queue's retention (GENERATION_RETENTION_MS, checked by `verifyRow`'s age rule BEFORE it reads this record).
 */
function pruneEntries(generations, at) {
  const keep = {};
  for (const [k, e] of Object.entries(generations)) if (e.at >= at - GENERATION_RETENTION_MS) keep[k] = e;
  return keep;
}

/**
 * Bump one row's generation on its own (the low-level counter primitive, `at` for pruning). KEY HOLDER ONLY, and NOT
 * what a transition uses any more: bumping here and writing the row afterwards is the round-6 window this file's
 * header describes, so production write sites go through `withGenerationBump` below. This stays for the counter's own
 * tests and for a caller that only needs to advance the record. Returns `{ok, generation, reason}`; `ok:false` means
 * nothing was written.
 */
export function bumpGeneration(id, { at = Date.now(), home = crowHome() } = {}) {
  const key = String(id);
  if (!ID_RE.test(key)) return { ok: false, generation: null, reason: "not a change id" };
  return withFileLock(home, (held) => {
    const rec = readRecordFile(home);
    if (!rec.ok) { warnOnce(rec.reason); return { ok: false, generation: null, reason: rec.reason }; }
    const keep = pruneEntries(rec.generations, at); // prune on every write
    const generation = Number(keep[key]?.generation ?? 0) + 1;
    keep[key] = { generation, at };
    // F2(b): the same rule as a whole transition — a section whose lock was taken over records nothing. Here the
    // section is synchronous, so this can only happen across processes; it still must not clobber the taker's write.
    if (!held.stillMine()) return { ok: false, generation: null, reason: "its lock was taken over mid-bump" };
    const w = writeRecord(home, keep);
    if (!w.ok) { warnOnce(w.reason); return { ok: false, generation: null, reason: w.reason }; }
    return { ok: true, generation, reason: null };
  });
}

/**
 * THE key-holder transition primitive (round 7): take the row's next generation and let the caller's ONE row UPDATE
 * decide whether that generation is spent.
 *
 * `fn(generation)` runs with the lock held and MUST be exactly "seal at `generation`, run the one UPDATE, report" — it
 * returns `true` when the UPDATE changed exactly one row and anything else when it did not. It is async only because
 * `db.execute` is; it must not await anything else (no network, no tool run, no other file: see the header).
 *
 * Returns `{ok, generation, committed, reason}`:
 *   - `{ok: true, committed: true, generation: g+1}` — the UPDATE landed and g+1 is in the record;
 *   - `{ok: true, committed: false, generation: g}` — the UPDATE changed no row (a lost CAS, a pinned seal that moved),
 *     OR the record had already moved AHEAD of the row the caller verified (see `expectedGeneration`): NOTHING was
 *     written and the row's generation is still g, so no real change is ever left behind a record that moved without it;
 *   - `{ok: false, committed: false}` — the counter could not be taken (unreadable record, a lock another writer holds,
 *     a record that cannot be written): the caller must write NOTHING (its UPDATE never ran);
 *   - `{ok: false, committed: true}` — the UPDATE landed but the record write did not: the accepted crash state (the row
 *     is sealed at g+1, the record says g, and that row is refused `failed: unsealed`, visibly);
 *   - `fn` throwing rethrows here, with nothing written and the lock released.
 *
 * F1 — `expectedGeneration` is the generation sealed in the row the CALLER verified (`store.js` hands over
 * `sealedGeneration(row)`), and it is compared with the record's CURRENT generation for this id UNDER THE LOCK. The
 * row's own verification happened outside it, so a row that verified at g while the record has meanwhile moved to g+1
 * must not be written: its pinned seals would match a bot's copy of exactly that old state, and the write would silently
 * undo the transition that got there first. A record AHEAD of the expectation calls nothing and writes nothing (the
 * caller treats it as a lost CAS); a record behind it is the accepted crash/prune shape the repair paths must be able to
 * work on and is left alone here. `null`/omitted means "no expectation" (the counter primitive's own callers).
 * `refuseRow` AND `expireRow` are the two sites that hand over the record's current generation instead, because neither
 * can trust its row's: a refused row does not verify at all, and an AGED row's seal may sit behind the record (the age
 * rule answers before the generation is consulted), so pinning the seal would leave such a row in the queue forever.
 */
export async function withGenerationBump(id, fn, { at = Date.now(), home = crowHome(), expectedGeneration } = {}) {
  const key = String(id);
  if (!ID_RE.test(key)) return { ok: false, generation: null, committed: false, reason: "not a change id" };
  if (typeof fn !== "function") throw new TypeError("withGenerationBump needs the transition as a function");
  const expected = expectedGeneration === undefined || expectedGeneration === null ? null : Number(expectedGeneration);
  if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) return { ok: false, generation: null, committed: false, reason: "not a generation" };
  return serialised(() => withFileLockAsync(home, async (held) => {
    const rec = readRecordFile(home);
    if (!rec.ok) { warnOnce(rec.reason); return { ok: false, generation: null, committed: false, reason: rec.reason }; }
    const keep = pruneEntries(rec.generations, at);
    const current = Number(keep[key]?.generation ?? 0);
    // F1: judged under the lock, against the row the caller verified. AHEAD = another writer legitimately moved this row
    // after that verify, so this transition's otherwise-matching pins would land on a state the queue has already left.
    if (expected !== null && current > expected) return { ok: true, generation: current, committed: false, reason: null };
    const generation = current + 1;
    const committed = (await fn(generation)) === true;
    // a lost CAS writes NOTHING: not the new generation, not the prune. The row that did move is the one the record
    // still describes, so it keeps verifying.
    if (!committed) return { ok: true, generation: current, committed: false, reason: null };
    // F2(b): the section may have outlived the stale window, so another writer took this lock over and its own section
    // (and record write) is in flight. The row UPDATE above HAS ALREADY LANDED, so this is the accepted, VISIBLE crash
    // shape — the row is sealed at g+1 while the record says g, and that row is refused `failed: unsealed` (with its
    // bell) on the next tick. Nothing is written here: never a record laid over the taker's.
    if (!held.stillMine()) return { ok: false, generation: null, committed: true, reason: "its lock was taken over mid-transition" };
    // F2(a): re-read the record RIGHT BEFORE writing and change ONLY this row's entry (plus the prune). A writer that
    // took the lock over and finished, or any writer whose record write raced ours, must keep its entry: writing back the
    // map this section read at its start would roll every other id's generation back, and an older seal would verify again.
    const fresh = readRecordFile(home);
    if (!fresh.ok) { warnOnce(fresh.reason); return { ok: false, generation: null, committed: true, reason: fresh.reason }; }
    const merged = pruneEntries(fresh.generations, at);
    merged[key] = { generation, at };
    const w = writeRecord(home, merged);
    if (!w.ok) { warnOnce(w.reason); return { ok: false, generation: null, committed: true, reason: w.reason }; }
    return { ok: true, generation, committed: true, reason: null };
  }));
}

/**
 * Create the record if it is not there yet (O_EXCL, never overwritten). Called by seal.js `ensureQueueKey`, the
 * gateway's boot step: an absent record has to mean a fault the queue fails closed on, never "nothing was ever
 * transitioned".
 */
export function ensureGenerationRecord(home = crowHome()) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) throw new Error(`the generation record's directory is not usable (${dir.reason})`);
  const path = generationRecordPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd;
  try { fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); }
  catch (e) {
    if (e?.code === "EEXIST") return { created: false }; // an existing record is judged by its reader, never rewritten
    throw e;
  }
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify({ version: GENERATION_VERSION, entries: {} }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return { created: true };
}