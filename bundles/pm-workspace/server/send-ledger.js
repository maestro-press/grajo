/**
 * PM Workspace — the owner's per-day send ledger, kept in a FILE that decides.
 *
 * crow.db is read-write inside contained bots, so a bot could insert, replay or reset any row
 * there (pm_digests, pm_send_requests). Whether today's digest is sent, retried or done, and how
 * much mail the owner's copy sends in a day, is therefore decided HERE, never by a crow.db row;
 * the pm_digests row is only a record.
 *
 * WHERE: <CROW_HOME>/pm-workspace-state/send-ledger.json (folder 0700, file 0600), beside the
 * data dir, never inside it. A contained bot never gets the Crow home bound (only a few named
 * files under it), and the data dir is the wrong place: an operator keep-list
 * (CROW_PI_CONTAIN_DATA_KEEP=pm-workspace) leaves <data>/pm-workspace inside a bot's read-write
 * data bind. A walled owner copy gets the folder through ADDON_STATE_DIRS (servers/shared/
 * addon-doors.js), read-write. The folder is created by the GATEWAY only (checkLedgerDir below). RESIDUAL: the default (non-contain) pi sandbox tier leaves the whole
 * filesystem writable, so there the file is only as safe as everything else the gateway's user
 * owns.
 *
 *   daily_attempts     daily-digest hand-offs today (bounded retries); a run with no SMTP is not one
 *   daily_last         'sending' | 'sent' | 'failed' | 'unknown' | null — the owner's own last attempt
 *   daily_code         its fixed code
 *   daily_reserved_at  when the owner reserved it (the fold line for requests)
 *   daily_final        today's digest reached 'sent' or 'unknown': never sent again today
 *   extras             bot-requested extra digests today (MAX_EXTRA_PER_DAY)
 *   forced             owner-forced re-sends today (MAX_FORCE_PER_DAY)
 *   idle_done          a run with no SMTP already recorded today's digest (ntfy-only installs)
 *
 * Every read-modify-write runs under an O_EXCL lock file beside the ledger (a stale lock is
 * broken after LOCK_STALE_MS). Counts are written BEFORE the send they cover. A file that exists
 * but cannot be parsed is refused (LEDGER_UNREADABLE): no send happens until it is removed.
 */
import { closeSync, existsSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { crowHome } from "./config.js";

export const MAX_DAILY_ATTEMPTS = 3;
export const MAX_EXTRA_PER_DAY = 3;
export const MAX_FORCE_PER_DAY = 3;
export const LEDGER_STATE_DIR = "pm-workspace-state";
export const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_POLL_MS = 25;

const STATUSES = new Set(["sending", "sent", "failed", "unknown"]);

export class LedgerError extends Error {
  constructor(code) {
    super(code);
    this.name = "LedgerError";
    this.code = code;
  }
}

export function defaultLedgerPath() {
  return join(crowHome(), LEDGER_STATE_DIR, "send-ledger.json");
}

function fresh(date, fileExisted) {
  return {
    date, daily_attempts: 0, daily_last: null, daily_code: null, daily_reserved_at: null,
    daily_final: false, extras: 0, forced: 0, idle_done: false, fileExisted,
  };
}

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const optStr = (v) => (v === null || v === undefined ? null : typeof v === "string" && v.length <= 64 ? v : undefined);

/** Today's ledger. A missing file, or one for another day, is a fresh day. */
export function readLedger(path, date) {
  if (!existsSync(path)) return fresh(date, false);
  let p;
  try {
    p = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new LedgerError("LEDGER_UNREADABLE");
  }
  if (!p || typeof p !== "object" || typeof p.date !== "string") throw new LedgerError("LEDGER_UNREADABLE");
  if (p.date !== date) return fresh(date, true);
  const out = {
    date,
    daily_attempts: count(p.daily_attempts),
    daily_last: optStr(p.daily_last),
    daily_code: optStr(p.daily_code),
    daily_reserved_at: optStr(p.daily_reserved_at),
    daily_final: p.daily_final,
    extras: count(p.extras),
    forced: count(p.forced ?? 0),
    idle_done: p.idle_done ?? false,
    fileExisted: true,
  };
  if (out.daily_attempts === null || out.extras === null || out.forced === null
    || typeof out.daily_final !== "boolean" || typeof out.idle_done !== "boolean"
    || out.daily_last === undefined || out.daily_code === undefined || out.daily_reserved_at === undefined
    || (out.daily_last !== null && !STATUSES.has(out.daily_last))) {
    throw new LedgerError("LEDGER_UNREADABLE");
  }
  return out;
}

/**
 * The ledger folder must already be a real 0700 directory of this user: the GATEWAY creates it
 * (servers/shared/addon-state-dirs.js). This code never makes it — in a walled copy a missing
 * folder would be a throwaway one inside the sandbox, and the cap would reset on every spawn.
 */
export function checkLedgerDir(path) {
  let st;
  try { st = lstatSync(dirname(path)); } catch { throw new LedgerError("LEDGER_UNWRITABLE"); }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new LedgerError("LEDGER_UNWRITABLE");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new LedgerError("LEDGER_UNWRITABLE");
  if ((st.mode & 0o777) !== 0o700) throw new LedgerError("LEDGER_UNWRITABLE");
}

/** Replace the ledger atomically (temp file + rename), file mode 0600. Throws on failure. */
export function writeLedger(path, ledger) {
  checkLedgerDir(path);
  const { fileExisted: _f, ...stored } = ledger;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(stored) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Take the O_EXCL lock beside the ledger; break one older than LOCK_STALE_MS. */
async function acquire(lockPath, nowMs) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
      return;
    } catch (err) {
      if (err?.code !== "EEXIST") throw new LedgerError("LEDGER_UNWRITABLE");
    }
    let age = 0;
    try { age = nowMs() - statSync(lockPath).mtimeMs; } catch { continue; } // gone: retry at once
    if (age > LOCK_STALE_MS) {
      try { unlinkSync(lockPath); } catch { /* another process broke it first */ }
      continue;
    }
    if (Date.now() > deadline) throw new LedgerError("LEDGER_LOCKED");
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * Read-modify-write today's ledger under the lock. `mutate(ledger)` is SYNCHRONOUS and returns a
 * decision object; when it sets `write: true` the (mutated) ledger is written before the lock is
 * released. Throws LedgerError (LEDGER_UNREADABLE | LEDGER_UNWRITABLE | LEDGER_LOCKED).
 * @param {{nowMs?: () => number}} [opts] the lock's staleness clock (test seam)
 */
export async function updateLedger(path, date, mutate, { nowMs = Date.now } = {}) {
  const lockPath = `${path}.lock`;
  checkLedgerDir(path);
  await acquire(lockPath, nowMs);
  try {
    const ledger = readLedger(path, date);
    const decision = mutate(ledger) || {};
    if (decision.write) {
      try { writeLedger(path, ledger); } catch { throw new LedgerError("LEDGER_UNWRITABLE"); }
    }
    return { ...decision, ledger };
  } finally {
    try { unlinkSync(lockPath); } catch { /* already gone */ }
  }
}
