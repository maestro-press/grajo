/**
 * Sealed bot JOBS (`bot_jobs`), under the keyed-hash module's key (S26).
 *
 * WHY. "Is this the owner's turn?" for a background job is `bot_jobs.principal === "owner"`, and
 * crow.db is bound read-write into every contained bot. Without a seal a bot with a shell can INSERT
 * `{bot_id: <any bot>, principal: "owner", goal: <anything>, status: "queued"}`; the runner claims
 * it and runs it as an OWNER turn — the owner's connected accounts and satellite tools, under any
 * bot's definition. Every owner-turn gate is only as strong as this row.
 *
 * THE MECHANISM. Every row carries `job_mac`, a keyed MAC (family `bot:job`, an `h1.` value from
 * `servers/shared/token-mac.js`) under `<CROW_HOME>/secrets/token-hmac.key`, the one key a bot
 * cannot read, over the canonical tuple `canonicalBotJob` builds. A bot can neither compute a MAC
 * nor reuse one from another row (the tuple carries the row's own job_id, bot_id and created_at,
 * and the family is in the MAC's domain).
 *
 * WHAT IS COVERED, field by field:
 *   job_id       — binds the MAC to this row; a MAC copied onto another row does not verify.
 *   bot_id       — WHICH bot's definition runs it; a sealed row moved to another bot fails.
 *   principal    — whose turn it is (null kept as null): the field the hole was about.
 *   sha256(goal) — WHAT the bot is told to do (hashed: the goal can be long; the hash binds it).
 *   deliver_to   — WHERE the result goes (a rewritten target could send an owner job's output
 *                  to a channel the bot controls).
 *   source, card_id, card_action — how the runner ROUTES it (a card job runs through the bridge's
 *                  board path, a generic job through the job body) and which card it acts on.
 *   schedule_id  — the schedule it belongs to (the "Run now" coalesce and the schedule history
 *                  read it).
 *   escalate     — whether it runs on the escalation model (cost, and a different model).
 *   created_at   — the claim ORDER, and it dates the tuple: a sealed tuple cannot be re-dated.
 *   generation   — the per-job generation (below).
 * WHAT IS NOT: status, attempts, result, error, tool_calls, pi_session_id, worker_pid, claimed_at,
 * started_at, ended_at. They are the runner's own bookkeeping, rewritten on every claim, re-queue
 * and finish; keeping them out means those updates need no re-sealing (and no key in the runner's
 * hot path). Their tampering is covered by the generation's LIVE check (a finished job cannot be
 * re-queued) and by the worker-pid checks the relay and the mount already make.
 *
 * THE GENERATION, AND THE LIFECYCLE. A MAC alone does not stop a REPLAY: status, attempts and
 * worker_pid are outside it, so a bot could set a finished (or running) owner job back to 'queued'
 * — its MAC still verifies. So the HOST-SIDE file `<CROW_HOME>/secrets/bot-job-generations.json`
 * (0600 in the 0700 secrets dir, beside the key) is the AUTHORITY on each sealed job's lifecycle:
 * a generation from a never-lowered counter (so a reused job id never matches an old tuple) and a
 * state, `queued` → `claimed{pid, attempt}` → `spent`:
 *   - the writer records `queued` BEFORE its INSERT;
 *   - the claim (`claimBotJob`) needs `queued` and records `claimed` BEFORE the job runs;
 *   - the terminal path records `spent` BEFORE its terminal UPDATE (`spendBotJob`); a spend the
 *     file cannot take leaves a tombstone instead, so it fails closed;
 *   - only host recovery (`recoverBotJobClaim`) moves `claimed` back to `queued`, and only for a
 *     claimer whose pid is dead, counting attempts from the file;
 *   - an owner turn needs `claimed` by exactly the claiming pid (`verifyBotJob`'s `claimedBy`).
 * The row's status says nothing to any of these. A finished job whose entry is spent, or pruned
 * (missing), is never claimed again.
 *
 * ERA. The pre-listen boot converter (`servers/gateway/boot/bot-job-mac.js`) seals existing rows and
 * records the era in the HOST-SIDE record `<CROW_HOME>/secrets/bot-job-era.json` (same shape and
 * hardened reader as `bot-def-era.json`). That record alone decides what an UNSEALED row means:
 *   "pre-era"   (fixtures, a deliberately un-upgraded box): accepted, as before this release;
 *   "converted": refused — the claim marks it 'refused';
 *   anything else (no record yet, unreadable, "failed", "skipped"): HELD — never run, never
 *               destroyed (`hold: true`), so a box whose gateway has not converted yet loses nothing.
 * A sealed row is checked in full in every state. A key problem (lost, invalid, missing) or an
 * unreadable generations file is also a HOLD: the row is not run, and not destroyed either.
 *
 * HOST-ONLY. This module holds the key (through token-mac). Bot-loadable code (the runner, the cron
 * scheduler, a bundle's server/) reaches it only through the import-free seam
 * `servers/shared/bot-job-seam.js`, which this module installs into on import.
 * `tests/bot-job-single-writer.test.js` keeps the INSERT here.
 */
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, linkSync, openSync, readFileSync,
  readSync, readdirSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { macToken, tokenMacKeyPath, verifyMacValue } from "./token-mac.js";
import {
  canonicalJson, ensureSigningKeyFor, readBotDefEraState, writeBotDefEraState,
} from "./bot-def-mac.js";
import { ensureSecretsDir } from "./secrets-dir.js";
import { installBotJobSealImpl } from "./bot-job-seam.js";

/** The family domain of a bot job's MAC. */
export const BOT_JOB_FAMILY = "bot:job";
/** The host-side era record's name inside the secrets dir. */
export const BOT_JOB_ERA_FILENAME = "bot-job-era.json";
/** Statuses that are NOT terminal: a job in one of these may still run. */
export const BOT_JOB_LIVE_STATUSES = Object.freeze(["queued", "running"]);
/** A job id a writer may create: the generators' shape, and what the actor-sig scope ref accepts. */
export const JOB_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const GENERATIONS_VERSION = 1;
/** The generations file's size cap (an entry is ~150 bytes; spent entries are pruned). */
const GENERATIONS_MAX_BYTES = 8 * 1024 * 1024;
const LOCK_STALE_MS = 30 * 1000;
const LOCK_ATTEMPTS = 400;
const LOCK_SLEEP_MS = 5;

/** A coded failure of the generations FILE (never of a job). */
export class BotJobStateError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "BotJobStateError";
    this.code = code;
  }
}

// ─── the canonical tuple ───────────────────────────────────────────────────

const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");
const asIs = (v) => (v === undefined ? null : v);

/**
 * The canonical MAC input for one row (see the header for each field). Values are taken AS STORED:
 * nothing is coerced, so a row whose types are not the ones the writer stores cannot verify as some
 * coerced reading of itself (verification also refuses such a row before hashing, "row-types").
 */
export function canonicalBotJob(row) {
  const goal = row?.goal;
  return canonicalJson({
    v: 1,
    job_id: asIs(row?.job_id),
    bot_id: asIs(row?.bot_id),
    principal: asIs(row?.principal),
    goal_sha256: typeof goal === "string" ? sha256Hex(goal) : null,
    deliver_to: asIs(row?.deliver_to),
    source: asIs(row?.source),
    schedule_id: asIs(row?.schedule_id),
    card_id: asIs(row?.card_id),
    card_action: asIs(row?.card_action),
    escalate: asIs(row?.escalate),
    created_at: asIs(row?.created_at),
    generation: asIs(row?.job_generation ?? row?.generation),
  });
}

/** `macToken("bot:job", canonicalBotJob(row))`. Throws `TokenMacKeyError` with no usable key. */
export function macBotJob(row, opts = {}) {
  return macToken(BOT_JOB_FAMILY, canonicalBotJob(row), keyLocation(opts));
}

const strOrNull = (v) => v === null || typeof v === "string";
const intOrNull = (v) => v === null || Number.isSafeInteger(v);

/** Are the stored columns exactly the types the writer stores (generation included)? */
export function botJobRowTypesOk(row) { return rowTypesOk(row); }
function rowTypesOk(row) {
  return typeof row.job_id === "string" && row.job_id !== ""
    && typeof row.bot_id === "string" && row.bot_id !== ""
    && typeof row.goal === "string"
    && strOrNull(asIs(row.principal)) && strOrNull(asIs(row.deliver_to)) && strOrNull(asIs(row.source))
    && strOrNull(asIs(row.card_action)) && strOrNull(asIs(row.created_at))
    && intOrNull(asIs(row.schedule_id)) && intOrNull(asIs(row.card_id))
    && (row.escalate === 0 || row.escalate === 1)
    && Number.isSafeInteger(row.job_generation) && row.job_generation >= 1;
}

// ─── paths ─────────────────────────────────────────────────────────────────

/** The secrets dir: the directory the KEY FILE itself lives in (never `dirname(dirname())`). */
function secretsDirOf(opts = {}) {
  return dirname(tokenMacKeyPath(keyLocation(opts)));
}

/** `<secrets>/bot-job-generations.json`. */
export function botJobGenerationsPath(opts = {}) {
  return opts.generationsPath || join(secretsDirOf(opts), "bot-job-generations.json");
}

/** `<secrets>/bot-job-era.json`. */
export function botJobEraStatePath(opts = {}) {
  return opts.eraStatePath || join(secretsDirOf(opts), BOT_JOB_ERA_FILENAME);
}

// ─── the era record (the bot-def record's hardened reader/writer, on its own file) ─────────

/** `{state: "absent"|"unreadable"|"converted"|"failed"|"skipped"|"pre-era", doc?}`. */
export function readBotJobEraState(opts = {}) {
  let path;
  try { path = botJobEraStatePath(opts); } catch { return { state: "unreadable" }; }
  return readBotDefEraState({ ...keyLocation(opts), eraStatePath: path });
}

/** Record the era (atomic, 0600). "converted" is final. Throws when secrets/ cannot be written. */
export function writeBotJobEraState(state, meta = {}, opts = {}) {
  return writeBotDefEraState(state, meta, { ...keyLocation(opts), eraStatePath: botJobEraStatePath(opts) });
}

// ─── the generations file: the AUTHORITY on each sealed job's lifecycle ─────────────────
//
// One entry per sealed job that is not yet spent-and-pruned:
//   { g, at, state: "queued",  attempt }                       — written by the writer BEFORE its INSERT
//   { g, at, state: "claimed", attempt, pid, claimed_at }      — written by the claim BEFORE the job runs
//   { g, at, state: "spent",   attempt, spent_at }             — written by the terminal path BEFORE its UPDATE
// The row's status/attempts/worker_pid are bookkeeping a bot can rewrite; none of them decides
// anything. Only host recovery moves "claimed" back to "queued", and only for a dead claimer.
// A spend that cannot be written to the file leaves a TOMBSTONE (`bot-job-spent/<job_id>`, its own
// O_EXCL file, no lock needed); a tombstoned job is spent whatever the file says.

const ENTRY_STATES = Object.freeze(["queued", "claimed", "spent"]);

function emptyGenerations(path, { exists = false, corrupt = false } = {}) {
  return { path, exists, corrupt, next: 0, live: {} };
}

function cleanEntry(entry) {
  const g = Number(entry?.g);
  if (!Number.isSafeInteger(g) || g < 1) return null;
  const state = entry?.state === undefined ? "queued" : entry.state;
  if (!ENTRY_STATES.includes(state)) return null;
  const attempt = Number.isSafeInteger(entry?.attempt) && entry.attempt >= 0 ? entry.attempt : 0;
  const out = { g, at: typeof entry?.at === "string" ? entry.at : null, state, attempt };
  if (state === "claimed") {
    if (!Number.isSafeInteger(entry?.pid) || entry.pid < 1) return null;
    out.pid = entry.pid;
    out.start = typeof entry?.start === "string" && /^\d{1,20}$/.test(entry.start) ? entry.start : null;
    out.claimed_at = typeof entry?.claimed_at === "string" ? entry.claimed_at : null;
  }
  if (state === "spent") out.spent_at = typeof entry?.spent_at === "string" ? entry.spent_at : null;
  return out;
}

/**
 * Read the generations file. ENOENT is "no file" (`exists: false`); any other read error THROWS
 * (unreadable is not empty); structural damage is `corrupt: true`. An entry of an unknown shape is
 * dropped from the reading (it then reads as MISSING: never claimable).
 */
export function readBotJobGenerations(opts = {}) {
  const path = botJobGenerationsPath(opts);
  // HARDENED, like bot-def-mac.js reads its era record: opened O_NOFOLLOW and judged from the open
  // fd — a regular file, this user's, no group/other bits, at most GENERATIONS_MAX_BYTES. Anything
  // else is `unsafe` (every reader HOLDS on it; no writer touches it).
  let raw;
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!st.isFile() || st.size > GENERATIONS_MAX_BYTES || (st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
      return { ...emptyGenerations(path, { exists: true }), unsafe: true };
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    raw = buf.subarray(0, off).toString("utf8");
  } catch (err) {
    if (err.code === "ENOENT") return emptyGenerations(path);
    if (err.code === "ELOOP" || err.code === "EMLINK") return { ...emptyGenerations(path, { exists: true }), unsafe: true };
    throw new BotJobStateError("BOT_JOB_GENERATIONS_UNREADABLE", `bot job generations ${path} could not be read: ${err.message}`, err);
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
  let j;
  try { j = JSON.parse(raw); } catch { return emptyGenerations(path, { exists: true, corrupt: true }); }
  if (!j || typeof j !== "object" || Array.isArray(j)) return emptyGenerations(path, { exists: true, corrupt: true });
  const next = Number(j.next);
  const live = j.live === undefined ? {} : j.live;
  if (!Number.isSafeInteger(next) || next < 0 || !live || typeof live !== "object" || Array.isArray(live)) {
    return emptyGenerations(path, { exists: true, corrupt: true });
  }
  const out = {};
  for (const [id, entry] of Object.entries(live)) {
    const e = cleanEntry(entry);
    if (e) out[String(id)] = e;
  }
  return { path, exists: true, corrupt: false, next, live: out };
}

function writeBotJobGenerations(path, next, live) {
  ensureSecretsDir(dirname(path));
  const body = { v: GENERATIONS_VERSION, next, live, updated_at: new Date().toISOString() };
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(body) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dirname(path), "r");
    fsyncSync(dfd);
    closeSync(dfd);
  } catch { /* best effort */ }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Take over an abandoned lock without letting two takers both win (bot-def-mac.js's rule). */
function takeOverStaleLock(lockPath) {
  let stale;
  try { stale = lstatSync(lockPath); } catch { return false; }
  if (!stale.isFile()) return false;
  if (Date.now() - stale.mtimeMs <= LOCK_STALE_MS) return false;
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try { renameSync(lockPath, aside); } catch { return false; }
  let moved;
  try { moved = lstatSync(aside); } catch { return false; }
  if (moved.ino !== stale.ino || moved.dev !== stale.dev) {
    try { linkSync(aside, lockPath); } catch { /* superseded */ }
    try { unlinkSync(aside); } catch { /* already gone */ }
    return false;
  }
  try { unlinkSync(aside); } catch { /* the O_EXCL retry decides */ }
  return true;
}

/**
 * Cross-process read-modify-write lock (`<file>.lock`, O_EXCL 0600): the gateway, the bridge tick
 * and the gateways host all write this file. The critical section is synchronous.
 */
function withFileLock(path, fn) {
  const lockPath = `${path}.lock`;
  ensureSecretsDir(dirname(path));
  let fd = null;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (takeOverStaleLock(lockPath)) continue;
      sleepSync(LOCK_SLEEP_MS);
    }
  }
  if (fd === null) throw new BotJobStateError("BOT_JOB_GENERATIONS_LOCKED", `bot job generations ${path} is locked by another process`);
  try {
    try { writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })); } catch { /* the file IS the lock */ }
    return fn();
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(lockPath); } catch { /* gone */ }
  }
}

/**
 * Read-modify-write under the lock. A corrupt or unsafe file is never written. A MISSING file is
 * created only when `allowCreate` (the boot seed, and a plan before the era is converted);
 * otherwise the call throws BOT_JOB_GENERATIONS_MISSING: once jobs are sealed, a lost file must be
 * restored, never started over (that would reset the counter and forget every live job).
 */
function lockedUpdate(opts, mutate, { allowCreate = false } = {}) {
  const path = botJobGenerationsPath(opts);
  return withFileLock(path, () => {
    const st = readBotJobGenerations(opts);
    if (st.corrupt || st.unsafe) {
      throw new BotJobStateError("BOT_JOB_GENERATIONS_CORRUPT", `bot job generations ${path} is ${st.unsafe ? "not a private regular file" : "corrupt"}; left untouched`);
    }
    if (!st.exists && !allowCreate) {
      noteMissing(st.path);
      throw new BotJobStateError("BOT_JOB_GENERATIONS_MISSING", `bot job generations ${path} is missing; restore it from the instance's backups`);
    }
    const live = { ...st.live };
    const res = mutate({ st, live });
    if (res && res.write === false) return res.value;
    writeBotJobGenerations(path, res?.next ?? st.next, live);
    return res?.value;
  });
}

let missingLoudAt = 0;
/** One line per 24 h: the generations file is missing, so no sealed job is claimed or spent. */
function noteMissing(path) {
  const t = Date.now();
  if (t - missingLoudAt <= 24 * 60 * 60 * 1000) return;
  missingLoudAt = t;
  console.error(`[bot-job] ${path} is missing, so no sealed job is claimed, spent or written until it is restored from the instance's backups.`);
}

/**
 * Spends neither the file nor a tombstone could take, in THIS process's memory: every tick retries
 * them (`retryPendingBotJobSpends`), and until one lands this process treats the job as spent
 * (never claims it, never gives it an owner turn).
 */
const pendingSpends = new Set();
/** The job ids whose spend is still waiting (a copy). */
export function pendingBotJobSpends() { return [...pendingSpends]; }

/** `/proc/<pid>/stat` field 22 (the process start time, in clock ticks since boot), or null. */
export function processStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const start = rest[19];
    return typeof start === "string" && /^\d{1,20}$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

// ─── tombstones (a spend the file could not take) ────────────────────────────

const TOMBSTONE_DIR = "bot-job-spent";
function tombstonePath(jobId, opts = {}) {
  return join(dirname(botJobGenerationsPath(opts)), TOMBSTONE_DIR, String(jobId));
}
function hasTombstone(jobId, opts = {}) {
  if (!JOB_ID_RE.test(String(jobId))) return false;
  try { lstatSync(tombstonePath(jobId, opts)); return true; } catch (err) { return err.code !== "ENOENT"; }
}
function writeTombstone(jobId, opts = {}) {
  if (!JOB_ID_RE.test(String(jobId))) return false;
  const p = tombstonePath(jobId, opts);
  try {
    ensureSecretsDir(dirname(p));
    const fd = openSync(p, "w", 0o600);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    return true;
  } catch {
    return false;
  }
}

/**
 * Is the CLAIMER alive: the pid exists AND (when the claim recorded one) its start time is the
 * same — a recycled pid is another process, not the claimer.
 */
/**
 * Remove tombstones whose job the FILE already holds as spent (or no longer holds at all), older
 * than `olderThanMs` (past the longest job lifetime), at most `max` per pass. A tombstone whose job
 * the file still reads queued or claimed is kept: it is what keeps that job spent. Never throws.
 * @returns {string[]} the job ids whose tombstone was removed
 */
export function pruneBotJobTombstones({ max = 200, olderThanMs = 24 * 60 * 60 * 1000, now = Date.now(), ...opts } = {}) {
  const removed = [];
  try {
    const st = readBotJobGenerations(opts);
    if (!st.exists || st.corrupt || st.unsafe) return removed;
    const dirPath = join(dirname(botJobGenerationsPath(opts)), TOMBSTONE_DIR);
    let names;
    try { names = readdirSync(dirPath); } catch { return removed; }
    for (const name of names) {
      if (removed.length >= max) break;
      if (!JOB_ID_RE.test(name)) continue;
      const e = st.live[name];
      if (e && e.state !== "spent") continue;
      const p = join(dirPath, name);
      let ls;
      try { ls = lstatSync(p); } catch { continue; }
      if (!ls.isFile() || now - ls.mtimeMs <= olderThanMs) continue;
      try { unlinkSync(p); removed.push(name); } catch { /* left for the next pass */ }
    }
  } catch { /* upkeep never fails a caller */ }
  return removed;
}

function pidAlive(pid, start = null) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (err) { if (err?.code !== "EPERM") return false; }
  if (start == null) return true;
  return processStartTime(pid) === start;
}

// ─── lifecycle moves ─────────────────────────────────────────────────────────

/**
 * Plan a NEW generation for a job about to be written: `next + 1` from the never-lowered counter,
 * recorded as `queued`, written and fsynced BEFORE the INSERT.
 */
export function planBotJobGeneration(jobId, opts = {}) {
  const id = String(jobId ?? "");
  if (!id) throw new Error("a bot job needs a job_id");
  if (pendingSpends.has(id)) throw new BotJobStateError("BOT_JOB_ID_TAKEN", `bot job ${id} already has an entry`);
  // A new file only before the era is converted: after it, a missing file is restored, never begun again.
  const allowCreate = readBotJobEraState(opts).state !== "converted";
  return lockedUpdate(opts, ({ st, live }) => {
    if (live[id]) throw new BotJobStateError("BOT_JOB_ID_TAKEN", `bot job ${id} already has an entry`);
    const g = st.next + 1;
    live[id] = { g, at: new Date().toISOString(), state: "queued", attempt: 0 };
    return { next: g, value: g };
  }, { allowCreate });
}

/** The write did not land: drop the planned entry (only if it is still this plan's, unclaimed). */
export function abandonBotJobGeneration(jobId, g, opts = {}) {
  const id = String(jobId ?? "");
  try {
    return lockedUpdate(opts, ({ live }) => {
      if (live[id]?.g !== g || live[id]?.state !== "queued") return { write: false, value: false };
      delete live[id];
      return { value: true };
    });
  } catch {
    return false;
  }
}

/**
 * CLAIM a job: the row must verify (MAC + this generation) and its entry must be `queued` — then
 * the entry becomes `claimed{pid, attempt + 1}`, written and fsynced under the file lock BEFORE
 * the caller runs anything. A pre-era unsealed row claims with no file work.
 * @returns {{ok: boolean, reason: string, hold?: boolean, attempt?: number}} `hold`: leave the row
 *   alone (cannot judge, the file could not be written, or another live claim holds it).
 */
export function claimBotJob(row, { pid = process.pid, ...opts } = {}) {
  const v = verifyBotJob(row, { live: false, ...opts });
  if (!v.ok) return v;
  if (v.reason === "pre-era") return { ok: true, reason: "pre-era" };
  if (!Number.isSafeInteger(pid) || pid < 1) return { ok: false, reason: "bad-pid", hold: true };
  const id = String(row.job_id);
  if (hasTombstone(id, opts) || pendingSpends.has(id)) return { ok: false, reason: "spent" };
  const start = processStartTime(pid);
  try {
    return lockedUpdate(opts, ({ live }) => {
      const e = live[id];
      if (!e) return { write: false, value: { ok: false, reason: "not-live" } };
      if (e.g !== row.job_generation) return { write: false, value: { ok: false, reason: "generation-mismatch" } };
      if (e.state === "spent") return { write: false, value: { ok: false, reason: "spent" } };
      if (e.state === "claimed") return { write: false, value: { ok: false, reason: "claimed", hold: true } };
      const attempt = e.attempt + 1;
      live[id] = { g: e.g, at: e.at, state: "claimed", attempt, pid, start, claimed_at: new Date().toISOString() };
      return { value: { ok: true, reason: "mac", attempt } };
    });
  } catch (err) {
    // Missing, corrupt, unsafe or locked: a HOLD — nothing claimed, nothing refused or spent.
    return { ok: false, reason: String(err?.code || "generations-unwritable"), hold: true };
  }
}

/** Undo THIS process's claim (its row UPDATE did not land): claimed{pid} → queued, attempt kept down. */
export function releaseBotJobClaim(jobId, pid = process.pid, opts = {}) {
  const id = String(jobId ?? "");
  try {
    return lockedUpdate(opts, ({ live }) => {
      const e = live[id];
      if (!e || e.state !== "claimed" || e.pid !== pid) return { write: false, value: false };
      live[id] = { g: e.g, at: e.at, state: "queued", attempt: Math.max(0, e.attempt - 1) };
      return { value: true };
    });
  } catch {
    return false;
  }
}

/**
 * The job reached a terminal state (finished, failed, refused, cancelled): it can never be claimed
 * again. Called BEFORE the terminal UPDATE. If the file cannot take it, a tombstone does; if
 * neither can be written, one line is logged and `false` returned (the entry is then still
 * `claimed` by a live process, and recovery re-queues only a DEAD claimer's job).
 * @returns {boolean} the job is spent (file or tombstone)
 */
export function spendBotJob(jobId, opts = {}) {
  const id = String(jobId ?? "");
  if (!id) return false;
  try {
    lockedUpdate(opts, ({ live }) => {
      const e = live[id];
      if (!e || e.state === "spent") return { write: false, value: true };
      live[id] = { g: e.g, at: e.at, state: "spent", attempt: e.attempt, spent_at: new Date().toISOString() };
      return { value: true };
    });
    pendingSpends.delete(id);
    return true;
  } catch (err) {
    if (err?.code === "BOT_JOB_GENERATIONS_MISSING") {
      // A missing file is a hold: nothing is written anywhere; the spend waits in memory.
      pendingSpends.add(id);
      return false;
    }
    if (writeTombstone(id, opts)) {
      console.warn(`[bot-job] job ${JOB_ID_RE.test(id) ? id : "(unprintable id)"}: the spend could not be written to the generations file (${err?.code || "error"}); a tombstone holds it spent`);
      return true;
    }
    pendingSpends.add(id);
    console.error(`[bot-job] job ${JOB_ID_RE.test(id) ? id : "(unprintable id)"}: the spend could not be written anywhere (${err?.code || "error"}); it waits in memory, retried every tick, and this process never runs it again`);
    return false;
  }
}

/** Retry every spend waiting in memory (each runner tick). @returns {string[]} the ids that landed */
export function retryPendingBotJobSpends(opts = {}) {
  const landed = [];
  for (const id of [...pendingSpends]) {
    const before = console.error;
    console.error = () => {}; // one line was logged when it first failed
    try { if (spendBotJob(id, opts)) landed.push(id); } finally { console.error = before; }
  }
  return landed;
}

/** Claims whose claimer is dead: `[{ jobId, pid, attempt }]`. Never throws. */
export function listStaleBotJobClaims({ alive = pidAlive, ...opts } = {}) {
  try {
    const st = readBotJobGenerations(opts);
    if (!st.exists || st.corrupt) return [];
    return Object.entries(st.live)
      .filter(([, e]) => e.state === "claimed" && !alive(e.pid, e.start ?? null))
      .map(([jobId, e]) => ({ jobId, pid: e.pid, attempt: e.attempt }));
  } catch {
    return [];
  }
}

/**
 * HOST RECOVERY of one dead claim — the only move from `claimed` back to `queued`. `row` is the
 * job's row (or null when it is gone). Requires the entry `claimed` by a pid that is DEAD now (read
 * again under the lock), no tombstone, and the row's MAC to verify for this generation.
 *   a row that already reads terminal → `spent` ("row-finished": the run finished, its spend was
 *   lost — never re-queued); attempt < maxAttempts → `queued` ("requeued"); otherwise, or with no
 *   usable row → `spent`. The caller's row UPDATE is guarded `AND status='running'`.
 * @returns {{action: "requeued"|"spent"|"none"|"hold", attempt?: number, reason?: string}}
 */
export function recoverBotJobClaim(row, { alive = pidAlive, maxAttempts = 3, jobId = null, ...opts } = {}) {
  const id = String(row?.job_id ?? jobId ?? "");
  if (!id) return { action: "none", reason: "no-id" };
  if (hasTombstone(id, opts) || pendingSpends.has(id)) {
    spendBotJob(id, opts);
    return { action: "spent", reason: "tombstone" };
  }
  let rowOk = false;
  if (row) {
    const v = verifyBotJob(row, { live: false, ...opts });
    if (v.hold) return { action: "hold", reason: v.reason };
    rowOk = v.ok && v.reason === "mac";
  }
  try {
    return lockedUpdate(opts, ({ live }) => {
      const e = live[id];
      if (!e || e.state !== "claimed") return { write: false, value: { action: "none", reason: e ? e.state : "not-live" } };
      if (alive(e.pid, e.start ?? null)) return { write: false, value: { action: "none", reason: "claimer-alive" } };
      // A row that already reads terminal finished its run (its spend was lost): spend, never re-queue.
      if (row && !BOT_JOB_LIVE_STATUSES.includes(row.status)) {
        live[id] = { g: e.g, at: e.at, state: "spent", attempt: e.attempt, spent_at: new Date().toISOString() };
        return { value: { action: "spent", attempt: e.attempt, reason: "row-finished" } };
      }
      // An OWNER job is never re-run by Crow on its own (lane B I2): its turn was interrupted, so
      // it is spent and the owner re-queues it from the board if it is still wanted. `principal`
      // is inside the MAC, so only a verified row counts as the owner's here — and an unverified
      // row is spent below anyway.
      if (rowOk && row.principal === "owner") {
        live[id] = { g: e.g, at: e.at, state: "spent", attempt: e.attempt, spent_at: new Date().toISOString() };
        return { value: { action: "spent", attempt: e.attempt, reason: "owner-interrupted" } };
      }
      if (rowOk && e.g === row.job_generation && e.attempt < maxAttempts) {
        live[id] = { g: e.g, at: e.at, state: "queued", attempt: e.attempt };
        return { value: { action: "requeued", attempt: e.attempt } };
      }
      live[id] = { g: e.g, at: e.at, state: "spent", attempt: e.attempt, spent_at: new Date().toISOString() };
      return { value: { action: "spent", attempt: e.attempt, reason: rowOk ? "max-attempts" : "row-unverified" } };
    });
  } catch (err) {
    return { action: "hold", reason: String(err?.code || "generations-unwritable") };
  }
}

/**
 * The boot converter's ONE write: a fresh generation for every row it seals, in one file update.
 * `entries` = [{ jobId, live: boolean, pid?: number, attempt?: number }]: a live entry with a pid is
 * recorded `claimed` by it (a running job), one without `queued`; a history row gets NO entry (it is
 * missing, so never claimable). Returns Map jobId → generation.
 */
export function seedBotJobGenerations(entries, opts = {}) {
  return lockedUpdate(opts, ({ st, live }) => {
    let next = st.next;
    const out = new Map();
    const at = new Date().toISOString();
    for (const e of entries) {
      const id = String(e?.jobId ?? "");
      if (!id) continue;
      next += 1;
      out.set(id, next);
      const attempt = Number.isSafeInteger(e.attempt) && e.attempt >= 0 ? e.attempt : 0;
      if (!e.live) delete live[id];
      else if (Number.isSafeInteger(e.pid) && e.pid > 0) live[id] = { g: next, at, state: "claimed", attempt: Math.max(1, attempt), pid: e.pid, claimed_at: at };
      else live[id] = { g: next, at, state: "queued", attempt };
    }
    return { next, value: out };
  }, { allowCreate: true });
}

/**
 * Bounded upkeep (the runner runs it periodically, the gateway at boot):
 *  - a SPENT entry older than `retentionMs` is removed (a missing entry is just as unclaimable);
 *  - a QUEUED entry with no row at all, older than `orphanMs` (a writer that crashed between its
 *    plan and its INSERT) is marked spent, never removed in the same pass;
 *  - nothing else is ever touched: a queued or claimed entry stays whatever its row says.
 * At most `max` entries change per pass. `statusOf(jobId)` → the row's status, or null when there
 * is no row (only existence is read: the status column is bot-writable).
 * @returns {string[]} the job ids removed or marked
 */
export function pruneBotJobLive(statusOf, { orphanMs = 60 * 60 * 1000, retentionMs = 24 * 60 * 60 * 1000, max = 500, now = Date.now(), ...opts } = {}) {
  try {
    return lockedUpdate(opts, ({ live }) => {
      const changed = [];
      for (const [id, entry] of Object.entries(live)) {
        if (changed.length >= max) break;
        if (entry.state === "spent") {
          const t = Date.parse(entry.spent_at || entry.at || "");
          if (!Number.isFinite(t) || now - t > retentionMs) {
            delete live[id];
            changed.push(id);
          }
          continue;
        }
        if (entry.state === "queued") {
          const t = Date.parse(entry.at || "");
          const age = Number.isFinite(t) ? now - t : Infinity;
          if (age > orphanMs && statusOf(id) == null) {
            live[id] = { g: entry.g, at: entry.at, state: "spent", attempt: entry.attempt, spent_at: new Date(now).toISOString() };
            changed.push(id);
          }
        }
      }
      return changed.length ? { value: changed } : { write: false, value: [] };
    });
  } catch {
    return [];
  }
}

// ─── verification ──────────────────────────────────────────────────────────

/**
 * Is this row a job a key holder wrote, unchanged — and (with `live`, the default) one that may
 * still run? Synchronous, never throws.
 *   live: false      — the MAC only (history).
 *   live: true       — and its entry holds this generation, is not spent and has no tombstone.
 *   claimedBy: <pid> — and its entry is `claimed` by exactly that pid (an owner turn).
 *
 * @returns {{ok: boolean, reason: string, hold?: boolean}} `hold` on a refusal means "cannot judge
 *   now": leave the row alone (see the header's ERA paragraph).
 */
export function verifyBotJob(row, { live = true, claimedBy = undefined, ...opts } = {}) {
  try {
    if (!row || typeof row !== "object") return { ok: false, reason: "row-types" };
    const mac = typeof row.job_mac === "string" && row.job_mac !== "" ? row.job_mac : null;
    if (!mac) {
      const era = readBotJobEraState(opts).state;
      if (era === "pre-era") return { ok: true, reason: "pre-era" };
      const columnless = !Object.prototype.hasOwnProperty.call(row, "job_mac");
      if (era === "converted") return { ok: false, reason: columnless ? "no-mac-column" : "no-mac" };
      return { ok: false, reason: "era-unknown", hold: true };
    }
    if (!rowTypesOk(row)) return { ok: false, reason: "row-types" };
    const verdict = verifyMacValue(BOT_JOB_FAMILY, canonicalBotJob(row), mac, keyLocation(opts));
    if (!verdict.ok) {
      if (verdict.reason === "key-lost" || verdict.reason === "key-invalid" || verdict.reason === "key-missing") {
        return { ok: false, reason: verdict.reason, hold: true };
      }
      if (verdict.form === "foreign") return { ok: false, reason: "foreign-mac" };
      if (verdict.form === "invalid") return { ok: false, reason: "mac-invalid" };
      return { ok: false, reason: "mac-mismatch" };
    }
    if (!live && claimedBy === undefined) return { ok: true, reason: "mac" };
    let st;
    try { st = readBotJobGenerations(opts); } catch { return { ok: false, reason: "generations-unreadable", hold: true }; }
    if (st.corrupt) return { ok: false, reason: "generations-corrupt", hold: true };
    if (st.unsafe) return { ok: false, reason: "generations-unsafe", hold: true };
    if (!st.exists) {
      noteMissing(st.path);
      return { ok: false, reason: "generations-missing", hold: true };
    }
    const entry = st.live[String(row.job_id)];
    if (!entry) return { ok: false, reason: "not-live" };
    if (entry.g !== row.job_generation) return { ok: false, reason: "generation-mismatch" };
    if (entry.state === "spent" || pendingSpends.has(String(row.job_id)) || hasTombstone(row.job_id, opts)) return { ok: false, reason: "spent" };
    if (claimedBy !== undefined) {
      if (entry.state !== "claimed" || entry.pid !== Number(claimedBy)) return { ok: false, reason: "not-claimed-by" };
      // The same pid must still be the same PROCESS (a recycled pid is not the claimer).
      if (entry.start != null && processStartTime(Number(claimedBy)) !== entry.start) return { ok: false, reason: "not-claimed-by" };
    }
    return { ok: true, reason: "mac" };
  } catch {
    return { ok: false, reason: "mac-invalid" };
  }
}

// ─── the writers (the ONE place a bot_jobs row is inserted) ──────────────────

/** `datetime('now')`'s own format (UTC, "YYYY-MM-DD HH:MM:SS"), so ordering and comparisons hold. */
export function sqliteNow(at = new Date()) {
  return at.toISOString().slice(0, 19).replace("T", " ");
}

export function generateJobId() {
  return "job-" + Date.now().toString(36) + "-" + randomBytes(4).toString("hex").slice(0, 6);
}

function intField(v, name) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new TypeError(`bot job ${name} must be an integer`);
  return n;
}

/** The writer's normal form of a job (the exact values the row will hold). */
function jobFields(fields = {}) {
  const job_id = fields.job_id == null || fields.job_id === "" ? generateJobId() : String(fields.job_id);
  if (!JOB_ID_RE.test(job_id)) throw new TypeError("a bot job id must match " + JOB_ID_RE);
  const bot_id = typeof fields.bot_id === "string" ? fields.bot_id : "";
  if (!bot_id) throw new TypeError("a bot job needs a bot_id");
  if (fields.goal === undefined || fields.goal === null) throw new TypeError("a bot job needs a goal");
  const dt = fields.deliver_to;
  return {
    job_id,
    bot_id,
    goal: String(fields.goal),
    deliver_to: dt == null ? null : (typeof dt === "string" ? dt : JSON.stringify(dt)),
    source: fields.source == null ? null : String(fields.source),
    schedule_id: intField(fields.schedule_id, "schedule_id"),
    card_id: intField(fields.card_id, "card_id"),
    card_action: fields.card_action == null ? null : String(fields.card_action),
    escalate: fields.escalate === true || fields.escalate === 1 || fields.escalate === "1" ? 1 : 0,
    // Only the owner is ever named; anything else is NULL, never the owner's turn.
    principal: fields.principal === "owner" ? "owner" : null,
    created_at: sqliteNow(),
  };
}

/**
 * Seal a job about to be written: plans its generation (file first), computes its MAC. The caller
 * writes `job` exactly and calls `abandon()` when its statement did not insert the row.
 */
export function sealBotJob(fields, opts = {}) {
  const job = jobFields(fields);
  ensureSigningKeyFor(keyLocation(opts));
  const g = planBotJobGeneration(job.job_id, opts);
  let job_mac;
  try {
    job_mac = macBotJob({ ...job, job_generation: g }, opts);
  } catch (err) {
    abandonBotJobGeneration(job.job_id, g, opts);
    throw err;
  }
  return {
    job: { ...job, job_mac, job_generation: g },
    abandon: () => abandonBotJobGeneration(job.job_id, g, opts),
  };
}

const INSERT_COLUMNS = ["job_id", "bot_id", "goal", "status", "deliver_to", "source", "schedule_id", "card_id",
  "card_action", "escalate", "principal", "created_at", "job_mac", "job_generation"];
const insertArgs = (job) => INSERT_COLUMNS.map((c) => (c === "status" ? "queued" : job[c]));
const INSERT_SQL = `INSERT INTO bot_jobs (${INSERT_COLUMNS.join(", ")}) VALUES (${INSERT_COLUMNS.map(() => "?").join(", ")})`;

/**
 * The INSERT statement for one sealed job, for a caller that runs it inside its own batch; the
 * caller calls `abandon()` if the batch fails. There is no SQL-level coalesce: a raw-status guard
 * (`NOT EXISTS … status='queued'`) reads a column a bot can write, so a planted row made every
 * "Run now" report a fake job (S26 round 8). Coalescing is the caller's, through the verified-live
 * check (`liveJobForSchedule`) under the routine run lock.
 * @returns {{statement: {sql: string, args: any[]}, job: object, abandon: () => boolean}}
 */
export function botJobInsertStatement(fields, opts = {}) {
  const { job, abandon } = sealBotJob(fields, opts);
  return { job, abandon, statement: { sql: INSERT_SQL, args: insertArgs(job) } };
}

/** INSERT one sealed queued job through a better-sqlite3 connection. @returns the job's fields */
export function insertBotJobSync(conn, fields, opts = {}) {
  const { job, abandon, statement } = botJobInsertStatement(fields, opts);
  let changes = 0;
  try {
    changes = conn.prepare(statement.sql).run(...statement.args).changes;
  } catch (err) {
    abandon();
    throw err;
  }
  if (changes !== 1) {
    abandon();
    throw new Error("the bot job was not written");
  }
  return job;
}

/** INSERT one sealed queued job through an `execute`-shaped async client. @returns the job's fields */
export async function insertBotJob(db, fields, opts = {}) {
  const { job, abandon, statement } = botJobInsertStatement(fields, opts);
  let res;
  try {
    res = await db.execute(statement);
  } catch (err) {
    abandon();
    throw err;
  }
  if (Number(res?.rowsAffected ?? 0) !== 1) {
    abandon();
    throw new Error("the bot job was not written");
  }
  return job;
}

/** The key-location seams token-mac takes, without the options that are ours. */
function keyLocation(opts = {}) {
  const out = {};
  for (const key of ["crowHome", "path", "statePath"]) {
    if (opts[key] !== undefined) out[key] = opts[key];
  }
  return out;
}

/**
 * The job ids the host generations file holds LIVE (queued or claimed, not tombstoned and not
 * waiting on a spend): the only candidates a coalescing check may count (round 8; a rowid window over
 * crow.db can be flooded). `null` when the file cannot be read: the caller treats that as busy.
 * @returns {string[]|null}
 */
export function liveBotJobIds(opts = {}) {
  let st;
  try { st = readBotJobGenerations(opts); } catch { return null; }
  if (st.corrupt || st.unsafe) return null;
  // No file: no job is live. (A writer then cannot queue one either once the era is converted: it
  // refuses to start a new file, so "not busy" never lets a second job through.)
  if (!st.exists) return [];
  const out = [];
  for (const [id, e] of Object.entries(st.live)) {
    if (e.state !== "queued" && e.state !== "claimed") continue;
    if (pendingSpends.has(id) || hasTombstone(id, opts)) continue;
    out.push(id);
  }
  return out;
}

/** (Re)install this module into the import-free seam. Done once on import. */
export function installBotJobSeal() {
  installBotJobSealImpl({
    insertSync: (conn, fields) => insertBotJobSync(conn, fields),
    insert: (db, fields) => insertBotJob(db, fields),
    verify: (row, o) => verifyBotJob(row, o),
    spend: (jobId) => spendBotJob(jobId),
    claim: (row, o) => claimBotJob(row, o),
    release: (jobId, pid) => releaseBotJobClaim(jobId, pid),
    staleClaims: (o) => listStaleBotJobClaims(o),
    recover: (row, o) => recoverBotJobClaim(row, o),
    prune: (statusOf, o) => pruneBotJobLive(statusOf, o),
    pruneTombstones: (o) => pruneBotJobTombstones(o),
    retrySpends: () => retryPendingBotJobSpends(),
    liveIds: () => liveBotJobIds(),
  });
}
installBotJobSeal();
