/**
 * The generation counter of each run's "Send to the rest" tap record, kept OUTSIDE crow.db:
 * `<CROW_HOME>/secrets/report-tap-generations.json` (0600 in a 0700 directory, like
 * `bot-def-generations.json`).
 *
 * WHY. The tap record (`servers/gateway/reports/mail-seal.js`, `send_rest:<runId>`) is MAC'd, but it
 * lives in bot-writable crow.db, so a bot could save a signed record and put it back after a resend
 * consumed an entry (a rollback). The record's generation is inside its MAC and must match this file,
 * so a restored older record is refused as behind.
 *
 * THE PROTOCOL (one writer at a time, serialized in-process by the caller):
 *   1. `planGeneration(runId)`: next = max(accepted, planned) + 1; write
 *      `{accepted, planned: next, pending: next}` and fsync, BEFORE the database write;
 *   2. the caller writes the record at generation `next`;
 *   3. `settleGeneration(runId, next, ok)`: on success `{accepted: next, planned: next, pending: null}`,
 *      on failure `{accepted, planned: next, pending: null}` (the abandoned generation stays planned, so
 *      it is never signed again).
 * A record verifies at exactly `accepted`, or at `pending` while a write is in flight (a crash between 2
 * and 3). EVERY generation is drawn from one instance-wide FLOOR (`floor`, the highest generation ever
 * planned for any run, and never below the wall clock in ms), so a run evicted from the file, or a file
 * that was lost and recreated, never plans a generation that an old saved record already carries. In the
 * process itself, the highest generation it ever issued or saw is a second floor (a lost file plus two plans
 * in one millisecond must not reuse a number).
 * Eviction is least-recently-used (a plan or settle moves its run to the end). The planned high-water is never lowered, so a generation that was ever planned and abandoned
 * can never verify later. A missing file means generation 0 everywhere (so every existing record is
 * refused: fail closed); an unusable file (wrong mode, owner, symlink, oversize, not JSON) refuses every
 * record and refuses to plan.
 *
 * HOST-ONLY: only the gateway reads or writes it (the secrets directory is never bound for bots).
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { resolveCrowHome } from "./crow-home.js";
import { readOwnerSecretText } from "./reports-private-scope.js";
import { withSecretsFileLock } from "./secrets-file-lock.js";

export const REPORT_TAP_GENERATIONS_FILE = "report-tap-generations.json";
const MAX_BYTES = 4 * 1024 * 1024;
/** The most runs the file keeps (oldest dropped first; a dropped run's tap record no longer verifies). */
const MAX_RUNS = 5000;

function homeOf(opts) {
  return opts?.crowHome ?? resolveCrowHome();
}

/**
 * The highest generation this PROCESS has issued or seen in the file. The file is the authority, but it can
 * be lost (deleted, or replaced by a fresh install), and the clock alone cannot order two plans made within
 * the same millisecond: `max(floor, Date.now()) + 1` would hand out the SAME generation twice, and a
 * generation must only ever grow. So every plan is also taken above this mark.
 */
let processHighWater = 0;

/** Raise the process high-water mark from a value this process read or issued. */
function noteGeneration(value) {
  if (Number.isSafeInteger(value) && value > processHighWater) processHighWater = value;
}

/** The whole file, or `{runs: {}}` when missing. Throws `generations_unusable` on a fault. */
function readAll(opts) {
  const file = readOwnerSecretText(homeOf(opts), REPORT_TAP_GENERATIONS_FILE, MAX_BYTES);
  if (file.missing) return { v: 1, floor: 0, runs: {} };
  if (file.fault) throw Object.assign(new Error("generations_unusable"), { code: "generations_unusable" });
  const parsed = JSON.parse(file.raw);
  if (!parsed || typeof parsed !== "object" || parsed.v !== 1 || !parsed.runs || typeof parsed.runs !== "object") {
    throw Object.assign(new Error("generations_unusable"), { code: "generations_unusable" });
  }
  if (!Number.isSafeInteger(parsed.floor) || parsed.floor < 0) parsed.floor = 0;
  // Any value read from the file counts as seen: a generation this process saw is never issued again.
  noteGeneration(parsed.floor);
  for (const raw of Object.values(parsed.runs)) {
    if (!raw || typeof raw !== "object") continue;
    noteGeneration(raw.accepted);
    noteGeneration(raw.planned);
    noteGeneration(raw.pending);
  }
  return parsed;
}

/** Put a run's entry last (most recently used), so eviction drops the least recently used first. */
function touch(all, runId, entry) {
  delete all.runs[String(runId)];
  all.runs[String(runId)] = entry;
}

function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("secrets_dir_unusable");
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new Error("secrets_dir_unusable");
  if ((Number(st.mode) & 0o777) !== 0o700) throw new Error("secrets_dir_unusable");
  return dir;
}

function writeAll(all, opts) {
  const dir = ensureSecretsDir(homeOf(opts));
  const ids = Object.keys(all.runs);
  if (ids.length > MAX_RUNS) for (const id of ids.slice(0, ids.length - MAX_RUNS)) delete all.runs[id];
  const tmp = join(dir, `.${REPORT_TAP_GENERATIONS_FILE}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(all));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, REPORT_TAP_GENERATIONS_FILE));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  const dfd = openSync(dir, "r");
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

function entryOf(all, runId) {
  const raw = all.runs[String(runId)];
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  if (!raw || typeof raw !== "object") return { accepted: 0, planned: 0, pending: null };
  return {
    accepted: num(raw.accepted),
    planned: Math.max(num(raw.planned), num(raw.accepted)),
    pending: Number.isInteger(raw.pending) && raw.pending > 0 ? raw.pending : null,
  };
}

/**
 * Does a record at generation `gen` verify for this run? Never throws: an unusable file answers false.
 */
export function generationAccepted(runId, gen, opts = {}) {
  try {
    const entry = entryOf(readAll(opts), runId);
    if (!Number.isInteger(gen) || gen < 1) return false;
    return gen === entry.accepted || (entry.pending != null && gen === entry.pending);
  } catch {
    return false;
  }
}

/** Hold the cross-process lock of this file around one read-modify-write (secrets-file-lock.js). */
function withGenerationsLock(opts, fn) {
  const dir = ensureSecretsDir(homeOf(opts));
  return withSecretsFileLock(join(dir, REPORT_TAP_GENERATIONS_FILE), fn);
}

/**
 * Step 1: plan and record the next generation for this run, before the database write. Throws. The file
 * is re-read inside a cross-process lock, so two gateway processes never plan the same generation or
 * lose each other's write.
 */
export async function planGeneration(runId, opts = {}) {
  return withGenerationsLock(opts, () => planGenerationLocked(runId, opts));
}

function planGenerationLocked(runId, opts) {
  const all = readAll(opts);
  const entry = entryOf(all, runId);
  const clock = Number.isFinite(opts.now) ? Math.floor(Number(opts.now)) : Date.now();
  const next = Math.max(entry.accepted, entry.planned, all.floor, clock, processHighWater) + 1;
  noteGeneration(next);
  all.floor = next;
  touch(all, runId, { accepted: entry.accepted, planned: next, pending: next });
  writeAll(all, opts);
  return next;
}

/** Step 3: settle the planned generation, accepted when the database write landed. Throws. */
export async function settleGeneration(runId, gen, ok, opts = {}) {
  return withGenerationsLock(opts, () => settleGenerationLocked(runId, gen, ok, opts));
}

function settleGenerationLocked(runId, gen, ok, opts) {
  const all = readAll(opts);
  const entry = entryOf(all, runId);
  const planned = Math.max(entry.planned, gen);
  noteGeneration(planned);
  all.floor = Math.max(all.floor, planned);
  touch(all, runId, ok
    ? { accepted: gen, planned, pending: null }
    : { accepted: entry.accepted, planned, pending: null });
  writeAll(all, opts);
}
