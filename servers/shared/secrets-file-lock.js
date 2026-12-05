/**
 * A cross-process lock for the gateway's read-modify-write ledgers in `<CROW_HOME>/secrets/`
 * (`report-request-marks.json`, `report-tap-generations.json`). Two gateway processes on one crow.db are
 * normal (the `--no-auth` companion, the overlap of an auto-update restart), and the scheduler's lease is
 * a bot-writable row, so an in-process lock alone lets two processes read the same ledger, both accept,
 * and one write lose the other's change.
 *
 * The lock is a file `<ledger>.lock` beside the ledger, holding `{pid, startedAt, token}`. It is created
 * WITH its content: the content goes to a uniquely named 0600 temp file (written and fsynced) that is then
 * hard-linked to the lock path (`link` fails with EEXIST while another holder has it), so there is never a
 * lock file without its content. A lock is stale only by its parsed content (its pid is not alive on this
 * host, or its `startedAt` is older than `staleMs`); a lock that does not parse is stale only once its file
 * mtime is older than `staleMs`. A stale lock is removed with `unlink` only after a re-read shows the same
 * inode and the same bytes as the lock that was judged; nothing is ever renamed over the lock path. The
 * window between that re-read and the unlink is a known, tiny one: a holder that releases and a new holder
 * that takes the lock inside it would lose it (both events within microseconds, after a 30 s stale age).
 * Acquiring waits in short steps up to `waitMs`, then throws `lock_timeout`. Release removes the lock only
 * while it still holds this holder's token. Inside the process, callers also queue on one promise chain
 * per lock path, so a process never spins against itself.
 *
 * The holder's work must be short (a ledger read, a database read, a ledger write): a holder slower than
 * `staleMs` can lose the lock. HOST-ONLY; no new dependencies.
 */
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";

const STALE_MS = 30 * 1000;
const WAIT_MS = 15 * 1000;
const STEP_MS = 15;

const chains = new Map();

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(err && err.code === "ESRCH");
  }
}

/** The lock as it stands: `{raw, ino, mtimeMs, parsed}` (parsed is null when it does not parse), or null. */
function readLock(path) {
  try {
    const st = lstatSync(path);
    const raw = readFileSync(path, "utf8");
    let parsed = null;
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && typeof value.token === "string") parsed = value;
    } catch {
      parsed = null;
    }
    return { raw, ino: st.ino, mtimeMs: st.mtimeMs, parsed };
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function isStale(lock, now, staleMs) {
  if (!lock.parsed) return now - lock.mtimeMs > staleMs; // no content yet, or half-written: by its age only
  const startedAt = Number(lock.parsed.startedAt);
  if (!Number.isFinite(startedAt) || now - startedAt > staleMs) return true;
  return !pidAlive(Number(lock.parsed.pid));
}

/** One attempt: true when this holder created the lock (with its content already in it). */
function tryCreate(path, token) {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    throw err;
  } finally {
    try { unlinkSync(tmp); } catch { /* gone */ }
  }
}

/** Remove a stale lock only while it is still the very lock that was judged (same inode, same bytes). */
function breakStale(path, judged) {
  let now;
  try {
    now = readLock(path);
  } catch {
    return;
  }
  if (!now || now.ino !== judged.ino || now.raw !== judged.raw) return; // released or replaced meanwhile
  try { unlinkSync(path); } catch { /* gone */ }
}

async function acquire(path, { staleMs, waitMs }) {
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryCreate(path, token)) return token;
    const lock = readLock(path);
    if (lock && isStale(lock, Date.now(), staleMs) && Date.now() < deadline) {
      breakStale(path, lock);
      continue;
    }
    if (Date.now() >= deadline) throw Object.assign(new Error("lock_timeout"), { code: "lock_timeout" });
    await new Promise((resolve) => setTimeout(resolve, STEP_MS));
  }
}

function release(path, token) {
  let lock;
  try {
    lock = readLock(path);
  } catch {
    return;
  }
  if (!lock || !lock.parsed || lock.parsed.token !== token) return;
  try { unlinkSync(path); } catch { /* gone */ }
}

/**
 * Run `fn` holding the cross-process lock for `ledgerPath` (the lock file is `<ledgerPath>.lock`). The
 * caller must re-read the ledger inside `fn`.
 */
export function withSecretsFileLock(ledgerPath, fn, { staleMs = STALE_MS, waitMs = WAIT_MS } = {}) {
  const path = `${ledgerPath}.lock`;
  const previous = chains.get(path) ?? Promise.resolve();
  const run = previous.then(async () => {
    const token = await acquire(path, { staleMs, waitMs });
    try {
      return await fn();
    } finally {
      release(path, token);
    }
  });
  const tail = run.then(() => {}, () => {});
  chains.set(path, tail);
  tail.then(() => { if (chains.get(path) === tail) chains.delete(path); });
  return run;
}
