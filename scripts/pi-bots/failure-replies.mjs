/**
 * "Already sent" record for the one automatic failure reply per Gmail thread.
 *
 * Lives OUTSIDE crow.db (crow.db is bot-writable): <CROW_HOME>/pi-bots/failure-replies.json,
 * dir 0700, file 0600, atomic write; plus per-key claim files in <dir>/claims/.
 *
 * FAIL CLOSED (supersedes the original brief's "fail open"): if the pi-bots dir is a
 * symlink or not ours, the record is a symlink, or the record/claim cannot be written,
 * NO apology is sent. A missed apology costs one email; a repeat costs the sender's trust.
 * (A merely missing or corrupt record file reads as empty; that is a first run, not a fault.)
 *
 * Cross-process safety: claiming uses openSync(<claims>/<sha256(key)>, "wx") — one atomic
 * syscall per key, no lock to go stale or steal (a mkdir lock held around check+record would
 * need a stale-lock policy). The per-message claim is permanent until pruned; the per-thread
 * claim expires after 24 h by file mtime (stale one is unlinked, then re-claimed with "wx";
 * two processes racing at exactly the 24 h boundary on different messages is the one
 * residual window, and the tick's own lock keeps ticks single-process anyway).
 */
import {
  mkdirSync, lstatSync, openSync, closeSync, readSync, writeSync, renameSync, unlinkSync,
  readdirSync, constants,
} from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";

export const FAILURE_REPLY_EN = "Sorry, something went wrong on my end and I couldn't answer this message, so please send it again in a little while.";
export const FAILURE_REPLY_ES = "Lo siento, algo falló de mi parte y no pude responder este mensaje, así que por favor envíalo de nuevo en un rato.";

const DAY = 24 * 3600e3;
const PRUNE_MS = 3 * DAY;
const CAP = 500;

function dirPath() { return join(resolveCrowHome(), "pi-bots"); }
function filePath() { return join(dirPath(), "failure-replies.json"); }
const threadKey = (b, t) => `t|${b}|${t}`;
const msgKey = (b, t, m) => `m|${b}|${t}|${m}`;
/** Claim file for a key (exported for tests). */
export function claimPathFor(key) {
  return join(dirPath(), "claims", createHash("sha256").update(key).digest("hex"));
}

/** Create (0700) or verify a directory: a real directory, owned by us. Throws otherwise. */
function ensureSafeDir(p) {
  try { mkdirSync(p, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("not a real directory");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error("not owned by this user");
}

/** Read the record; ENOENT/corrupt = empty; a symlink (ELOOP) or other fault throws. */
function load() {
  let fd;
  try { fd = openSync(filePath(), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (e) { if (e.code === "ENOENT") return {}; throw e; }
  try {
    const buf = Buffer.alloc(1 << 20);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const s = JSON.parse(buf.subarray(0, n).toString("utf8"));
    if (s && typeof s === "object" && s.entries && typeof s.entries === "object") return s.entries;
  } catch { /* corrupt = empty */ } finally { closeSync(fd); }
  return {};
}

/** Language for the apology; same rule as servers/gateway/bundle-first-admin.js readLanguage
 *  (not imported: scripts/pi-bots must not import gateway code). Sync better-sqlite3 handle. */
export function readLanguageSync(d) {
  try {
    const v = d.prepare("SELECT value FROM dashboard_settings WHERE key = 'language'").get()?.value;
    return v === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/** Write the record (prune >3 d, cap 500 newest) and prune old claim files. Throws on any fault. */
export function recordFailureReply({ botId, threadId, messageId, now = Date.now() }) {
  const dir = dirPath();
  ensureSafeDir(dir);
  const entries = load();
  entries[threadKey(botId, threadId)] = now;
  entries[msgKey(botId, threadId, messageId)] = now;
  let kept = Object.entries(entries).filter(([, ts]) => Number.isFinite(Number(ts)) && now - Number(ts) <= PRUNE_MS);
  if (kept.length > CAP) kept = kept.sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, CAP);
  const tmp = join(dir, `.failure-replies.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, JSON.stringify({ v: 1, entries: Object.fromEntries(kept) }));
  } catch (e) {
    closeSync(fd); try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  closeSync(fd);
  try { renameSync(tmp, filePath()); } catch (e) { try { unlinkSync(tmp); } catch { /* ignore */ } throw e; }
  pruneClaims(now);
}

function pruneClaims(now) {
  try {
    const cdir = join(dirPath(), "claims");
    for (const f of readdirSync(cdir)) {
      try {
        const st = lstatSync(join(cdir, f));
        if (now - st.mtimeMs > PRUNE_MS) unlinkSync(join(cdir, f));
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function claim(path, now, ttlMs) {
  const open = () => {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  };
  try { open(); return true; } catch (e) { if (e.code !== "EEXIST") throw e; }
  if (ttlMs == null) return false;
  const st = lstatSync(path);
  if (now - st.mtimeMs < ttlMs) return false;
  unlinkSync(path);
  try { open(); return true; } catch (e) { if (e.code === "EEXIST") return false; throw e; }
}

/**
 * Atomically decide whether THIS caller may send the apology for this inbound, and record it
 * (before the send, so a crash can never cause a repeat). Never throws: any fault is
 * `{ ok:false, reason }` (fail closed).
 */
export function claimFailureReply({ botId, threadId, messageId, now = Date.now() }) {
  try {
    const dir = dirPath();
    ensureSafeDir(dir);
    ensureSafeDir(join(dir, "claims"));
    const entries = load();
    const last = Number(entries[threadKey(botId, threadId)]);
    if (entries[msgKey(botId, threadId, messageId)] != null) return { ok: false, reason: "already-sent" };
    if (Number.isFinite(last) && now - last < DAY) return { ok: false, reason: "thread-cap" };
    if (!claim(claimPathFor(msgKey(botId, threadId, messageId)), now, null)) return { ok: false, reason: "claimed" };
    if (!claim(claimPathFor(threadKey(botId, threadId)), now, DAY)) return { ok: false, reason: "thread-claimed" };
    recordFailureReply({ botId, threadId, messageId, now });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: "state-unusable:" + (e && e.code || "error") };
  }
}
