/**
 * The gateway-held record of TERMINAL queued changes (queue stopgap, round 3): the ids of the `workspace_pending_changes`
 * rows a KEY HOLDER moved to a terminal state (applied_close, applied_live, failed, cancelled, expired — plus the
 * verified write on an applied row).
 *
 * Why. Every column of `workspace_pending_changes` lives in crow.db, which a contained bot can write — `state`
 * included, and the state seal (queue/seal.js) cannot catch a REPLAY of an earlier, genuinely sealed state: a bot can
 * copy a terminal row's `state`, `state_seal` and covered columns back to an older valid snapshot and have the
 * close-time applier or the live plugin apply the change a second time. So the one fact a replay cannot fake — "this
 * row already ended" — is kept OUTSIDE crow.db:
 *
 *   <CROW_HOME>/secrets/workspace-queue-terminal.json   — mode 0600 in the 0700 `secrets` directory, which a contained
 *                                                        bot's sandbox is never bound.
 *
 * The key holder APPENDS an id BEFORE it moves the row (queue/store.js `cas` on a terminal target, `markVerified`), and
 * every claim, offer and apply refuses a recorded id whatever the `state` column says (queue/apply.js,
 * live/routes-live.js). A row the key holder legitimately REOPENS (a cancelled Quick edit twin put back in the queue,
 * quick/actions.js) has its id dropped again — a bot cannot do that either.
 *
 * The file is created by `ensureQueueKey` (the gateway's boot step that also creates the queue key) at mode 0600, and
 * rewritten ATOMICALLY on every append, clear or prune: a temp file in the same directory, fsync'd, then renamed over
 * the record. Its reader follows the queue key's owner-file rules: the DIRECTORY must be a real (not symlinked)
 * directory this user owns at mode 0700, and the file is opened O_NOFOLLOW and judged on the descriptor that was
 * opened — regular, this user's, no group/other bits, size-capped — and read from that same descriptor. A record that
 * cannot be read that way is NEVER treated as empty: every claim and apply is refused, fail closed, with one log line.
 * (A MISSING record is such a fault: the gateway creates it at boot, so a bot-writable process deleting it is not
 * "nothing was terminal yet".)
 *
 * Entries are `{id, at}` (epoch ms of the terminal write). Every write PRUNES entries older than the queue's own row
 * retention (store.js EXPIRY_MS, 7 days) plus one day, so the record stays bounded while every id the queue can still
 * show is in it. KNOWN LIMIT: a row that HAS been terminal for longer than that loses its id here (the record must stay
 * bounded), so the guard covers the window in which a rolled-back row could still be claimed — a row applied eight days
 * ago is not offered by anything the queue shows any more, and its file version undo still comes from
 * ws_drive_list_versions.
 *
 * Deliberately self-contained (no import of seal.js or store.js): a bundle `server/` file may not import
 * servers/sharing/identity.js or secret-box.js (tests/bot-seed-import-guard.test.js), and a circular import between the
 * key's reader and this file would be a trap. `crowHome` repeats seal.js's rule on purpose.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

/** The record's file name inside `<CROW_HOME>/secrets`. */
export const TERMINAL_FILE = "workspace-queue-terminal.json";
/** The record's shape version; anything else is refused (fail closed) rather than guessed at. */
export const TERMINAL_VERSION = 1;
/**
 * store.js `EXPIRY_MS` (7 days — a pending row's whole life) plus one day. An id can always be dropped once every row
 * it could name is past retention, and never sooner (an expired row's id must still be there while the row can be read).
 */
export const TERMINAL_RETENTION_MS = 8 * 86400e3;
/** A record bigger than this is not a record this queue wrote: refuse it rather than parse it. */
const MAX_BYTES = 4 * 1024 * 1024;
/** The queue's change-id shape (store.js CHANGE_ID_RE; repeated here to keep this file import-free). */
const ID_RE = /^pc_[0-9a-z]{6,40}$/;

/** The Crow home this process uses (the same rule as config.js and queue/seal.js). */
export const crowHome = () => process.env.CROW_HOME || join(homedir(), ".crow");
/** `<CROW_HOME>/secrets/workspace-queue-terminal.json`. */
export const terminalRecordPath = (home = crowHome()) => join(String(home), "secrets", TERMINAL_FILE);

const ownerOnly = (st) => (typeof process.getuid === "function" ? Number(st.uid) === process.getuid() : true) && (Number(st.mode) & 0o077) === 0;

/**
 * The 0700 `secrets` directory, or the reason it will not be trusted. Never created or repaired here: a directory
 * another principal can read (or that was swapped for a symlink) makes the record inside it untrustworthy however the
 * record itself looks.
 */
function secretsDirTrust(home) {
  const dir = dirname(terminalRecordPath(home));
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
  console.warn(`[workspace-queue] terminal record: refused (${reason}); every queued change is refused until it is fixed`);
}

/** {version, entries:[{id,at}]} or the reason it is not that shape. */
function parseRecord(text) {
  let v;
  try { v = JSON.parse(text); } catch { return { ok: false, reason: "it is not valid JSON" }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "it is not a JSON object" };
  if (Number(v.version) !== TERMINAL_VERSION) return { ok: false, reason: "it is not a record this queue wrote (version)" };
  if (!Array.isArray(v.entries)) return { ok: false, reason: "it has no entries list" };
  const entries = [];
  for (const e of v.entries) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return { ok: false, reason: "an entry is not an object" };
    if (typeof e.id !== "string" || !ID_RE.test(e.id)) return { ok: false, reason: "an entry has no valid change id" };
    if (!Number.isFinite(Number(e.at))) return { ok: false, reason: "an entry has no timestamp" };
    entries.push({ id: e.id, at: Number(e.at) });
  }
  return { ok: true, entries };
}

/** Parsed entries, cached by the file's identity (path + size + mtime + ctime) — the mode/owner checks run every time. */
let cache = null;

/** The record as stored: {ok:true, entries} | {ok:false, reason}. Never "empty" for a record it cannot trust. */
function readRecordFile(home) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const path = terminalRecordPath(home);
  let fd;
  try { fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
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
    const stamp = `${String(home)}\u0000${size}\u0000${Number(st.mtimeMs)}\u0000${Number(st.ctimeMs)}`;
    if (cache && cache.stamp === stamp) return { ok: true, entries: cache.entries };
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, off); if (n <= 0) break; off += n; }
    if (off !== size) return { ok: false, reason: "it could not be read in full" };
    const parsed = parseRecord(buf.toString("utf8"));
    if (!parsed.ok) return parsed;
    cache = { stamp, entries: parsed.entries };
    return parsed;
  } finally { try { closeSync(fd); } catch { /* already closed */ } }
}

/** Replace the record atomically (temp file in the same 0700 directory, fsync, rename). */
function writeRecord(home, entries) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) return { ok: false, reason: dir.reason };
  const path = terminalRecordPath(home);
  const tmp = join(dirname(path), `.${TERMINAL_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600); // whatever the umask said
    writeSync(fd, JSON.stringify({ version: TERMINAL_VERSION, entries }));
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(tmp, path);
    cache = null;
    return { ok: true, reason: null };
  } catch (e) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* already closed */ } }
    try { unlinkSync(tmp); } catch { /* never created, or already gone */ }
    return { ok: false, reason: `it cannot be written (${e?.code || "write error"})` };
  }
}

/**
 * The record as this process may read it: {ok, reason, entries:[{id,at}], ids:Set}. A record it cannot read safely is
 * refused (ok:false) — callers must then refuse to claim and to apply. One log line per reason per process.
 */
export function readTerminalRecord(home = crowHome()) {
  const r = readRecordFile(home);
  if (!r.ok) { warnOnce(r.reason); return { ok: false, reason: r.reason, entries: [], ids: new Set() }; }
  return { ok: true, reason: null, entries: r.entries, ids: new Set(r.entries.map((e) => e.id)) };
}

/**
 * Append one terminal id (idempotent) and prune entries past retention. KEY HOLDER ONLY — and the caller writes this
 * BEFORE it moves the row, so a row that ended can never be un-ended by a bot. Returns {ok, reason}.
 */
export function noteTerminal(id, { at = Date.now(), home = crowHome() } = {}) {
  const key = String(id);
  if (!ID_RE.test(key)) return { ok: false, reason: "not a change id" };
  const rec = readRecordFile(home);
  if (!rec.ok) { warnOnce(rec.reason); return { ok: false, reason: rec.reason }; }
  const keep = rec.entries.filter((e) => e.at >= at - TERMINAL_RETENTION_MS); // prune on every write
  const already = keep.some((e) => e.id === key);
  if (!already) keep.push({ id: key, at });
  const unchanged = keep.length === rec.entries.length && keep.every((e, i) => e.id === rec.entries[i].id);
  if (unchanged) return { ok: true, reason: null }; // already recorded, nothing to prune: no write at all
  const w = writeRecord(home, keep);
  if (!w.ok) warnOnce(w.reason);
  return w;
}

/**
 * Drop one id — the key holder REOPENING a row it ended (the Quick edit twin a failed "Apply now" puts back in the
 * queue). An id that is not there costs no write.
 */
export function clearTerminal(id, { home = crowHome() } = {}) {
  const key = String(id);
  if (!ID_RE.test(key)) return { ok: true, reason: null };
  const rec = readRecordFile(home);
  if (!rec.ok) { warnOnce(rec.reason); return { ok: false, reason: rec.reason }; }
  if (!rec.entries.some((e) => e.id === key)) return { ok: true, reason: null };
  const w = writeRecord(home, rec.entries.filter((e) => e.id !== key));
  if (!w.ok) warnOnce(w.reason);
  return w;
}

/** Create the record if it is not there yet (O_EXCL, never overwritten). Called by seal.js `ensureQueueKey`. */
export function ensureTerminalRecord(home = crowHome()) {
  const dir = secretsDirTrust(home);
  if (!dir.ok) throw new Error(`the terminal record's directory is not usable (${dir.reason})`);
  const path = terminalRecordPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd;
  try { fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); }
  catch (e) {
    if (e?.code === "EEXIST") return { created: false }; // an existing record is judged by its reader, never rewritten
    throw e;
  }
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify({ version: TERMINAL_VERSION, entries: [] }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  cache = null;
  return { created: true };
}

/**
 * May this row be CLAIMED, OFFERED or APPLIED? `{ok:false}` when its id is recorded terminal, whatever its `state`
 * column says, or when the record cannot be read safely (fail closed). `reason` is "terminal" or "record".
 */
export function terminalGate(id, home = crowHome()) {
  const rec = readTerminalRecord(home);
  if (!rec.ok) return { ok: false, reason: "record", detail: rec.reason };
  if (rec.ids.has(String(id))) return { ok: false, reason: "terminal", detail: null };
  return { ok: true, reason: null, detail: null };
}