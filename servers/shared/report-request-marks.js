/**
 * The owner run request ledger, kept OUTSIDE crow.db: `<CROW_HOME>/secrets/report-request-marks.json`
 * (0600 in a 0700 directory, like `report-tap-generations.json`).
 *
 * WHY. An owner's Run now / Preview is a row in `report_run_requests` plus a MAC'd seal in `report_state`,
 * and both tables are bot-writable. The seal proves the owner asked ONCE; without a record of what was
 * already used, a bot could reset `claimed_at` (or re-insert the row and put the seal back) and get a real
 * owner run, mailing live recipients, as often as it liked. This file holds:
 *   - `epoch`: 32 random bytes made when the file is created and signed INSIDE every owner seal, so a
 *     seal made under an earlier file (one that was lost or recreated) never verifies again;
 *   - `consumed`: the random nonce of every owner request already used, with its sealed issue time. An
 *     entry is pruned once it is older than `REQUEST_REPLAY_HORIZON_MS`, and a seal older than that horizon
 *     is refused anyway, so pruning never reopens a replay.
 * Nothing in this file is derived from crow.db, and request ids play no part in replay safety. A missing
 * file is created with a fresh epoch (fail closed: every earlier seal is refused; the owner presses Run
 * again); an unusable file refuses every owner request.
 *
 * HOST-ONLY: only the gateway reads or writes it (the secrets directory is never bound for bots). The
 * callers serialize through `withMarksLock`, a CROSS-PROCESS lock (`secrets-file-lock.js`: an O_EXCL
 * lock file beside the ledger) plus an in-process queue, and re-read the ledger inside it; every write is
 * a temp file, fsync, rename and directory fsync.
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { resolveCrowHome } from "./crow-home.js";
import { readOwnerSecretText } from "./reports-private-scope.js";
import { withSecretsFileLock } from "./secrets-file-lock.js";

export const REPORT_REQUEST_MARKS_FILE = "report-request-marks.json";
/** How long an owner request may be used after the route sealed it; consumed nonces are kept this long. */
export const REQUEST_REPLAY_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
/** The most consumed nonces kept (within the horizon); past it a new consume is refused (fail closed). */
export const MAX_CONSUMED = 50000;
const MAX_BYTES = 8 * 1024 * 1024;
const EPOCH_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;

function homeOf(opts) {
  return opts?.crowHome ?? resolveCrowHome();
}

const unusable = () => Object.assign(new Error("request_marks_unusable"), { code: "request_marks_unusable" });

/** A new, empty ledger (not yet written). */
export function newMarks() {
  return { v: 2, epoch: randomBytes(32).toString("hex"), consumed: {} };
}

/**
 * The ledger, or null when it does not exist yet (a ledger in an earlier, unreleased layout counts as
 * missing: recreating it changes the epoch, which refuses every seal made under it). Throws
 * `request_marks_unusable` on a fault.
 */
export function readMarks(opts = {}) {
  const file = readOwnerSecretText(homeOf(opts), REPORT_REQUEST_MARKS_FILE, MAX_BYTES);
  if (file.missing) return null;
  if (file.fault) throw unusable();
  let parsed;
  try {
    parsed = JSON.parse(file.raw);
  } catch {
    throw unusable();
  }
  if (parsed && parsed.v === 1) return null;
  if (!parsed || parsed.v !== 2 || typeof parsed.epoch !== "string" || !EPOCH_RE.test(parsed.epoch)
    || !parsed.consumed || typeof parsed.consumed !== "object" || Array.isArray(parsed.consumed)) {
    throw unusable();
  }
  for (const [nonce, at] of Object.entries(parsed.consumed)) {
    if (!NONCE_RE.test(nonce) || !Number.isSafeInteger(at)) throw unusable();
  }
  return parsed;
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

/** Write the whole ledger atomically (temp file, fsync, rename, directory fsync). Throws. */
export function writeMarks(marks, opts = {}) {
  const dir = ensureSecretsDir(homeOf(opts));
  const tmp = join(dir, `.${REPORT_REQUEST_MARKS_FILE}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify({ v: 2, epoch: marks.epoch, consumed: marks.consumed }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, REPORT_REQUEST_MARKS_FILE));
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  const dfd = openSync(dir, "r");
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

/** Drop consumed nonces older than the horizon (they are refused by age anyway). */
export function pruneConsumed(marks, now) {
  const cutoff = Number(now) - REQUEST_REPLAY_HORIZON_MS;
  for (const [nonce, at] of Object.entries(marks.consumed)) {
    if (at < cutoff) delete marks.consumed[nonce];
  }
}

/**
 * Run `fn` with no other ledger reader-writer, in this process or any other gateway process on this
 * CROW_HOME, between its read and its write. Throws `secrets_dir_unusable` or `lock_timeout`.
 */
export async function withMarksLock(fn, opts = {}) {
  const dir = ensureSecretsDir(homeOf(opts));
  return withSecretsFileLock(join(dir, REPORT_REQUEST_MARKS_FILE), fn);
}
