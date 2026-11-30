/**
 * Perch scratch folders (item 23b, Perch half): a writable working folder for
 * every Perch session, for the bot's own helper scripts and intermediate
 * files, apart from the operator-visible outputs folder.
 *
 *   <world sessionDir>/.pi/scratch/<session id>/
 *
 * The session dir is already bound read-write into a contained bot, so the
 * folder needs no new bind; the gateway adds it to the child's write paths
 * (pi-lab's write/edit gate) and names it in a system-prompt section of its
 * own. It lives as long as the session: kept across hibernate/wake/adopt,
 * removed on stop, on archive (when no child is running), on bot delete and
 * by the boot sweep. It is never emptied for size: past SCRATCH_WARN_BYTES the
 * next spawn's prompt asks the bot to clean up.
 *
 * Every folder the gateway makes is recorded in a gateway-owned file,
 * <CROW_HOME>/perch-scratch/<bot>/<sid>.json (outside the bot's world tree),
 * holding the session dir it was made under. Removal and the sweep work from
 * those records only, never from a scan of bot-writable trees or from
 * bot-writable rows: a folder the gateway did not make is never removed.
 *
 * Link safety: `.pi`, `scratch` and `<sid>` must each be a real directory
 * (lstat, never a symlink); the created levels are made mode 700 one at a time;
 * before a removal the folder's realpath must equal
 * realpath(sessionDir)/.pi/scratch/<sid>. rmSync does not follow links inside
 * the folder. Known limit: a same-uid process could swap a parent for a link
 * between the check and the rmSync (path-based removal); the window is small
 * and the name removed is always `scratch/perchlive-<8 hex>`.
 *
 * Known limit (documented, low impact): the sweep trusts bot_sessions, and a
 * bot with crow.db write access can mark ANOTHER bot's session row stopped, so
 * the next boot sweep deletes that session's scratch folder (its own working
 * files only; never outputs, never the owner's files). The records and the
 * prompt copies themselves are never bound into a contained bot
 * (pi_contain.mjs instanceSecrets).
 */
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { BOT_ID_RE } from "../../scripts/pi-bots/bot-workspace-env.mjs";

export const SID_RE = /^perchlive-[0-9a-f]{8}$/;
/** Over this, the next spawn's prompt carries SCRATCH_WARN_TEXT. */
export const SCRATCH_WARN_BYTES = 512 * 1024 * 1024;
/** The usage walk stops here (bytes or entries); "capped" counts as over. */
export const SCRATCH_WALK_BYTES = 1024 * 1024 * 1024;
export const SCRATCH_WALK_ENTRIES = 20000;
export const SCRATCH_WARN_TEXT = "Your scratch folder is over 512 MB; delete what you no longer need.";
/** A record this young is never swept (a spawn racing its own row write). */
export const SWEEP_MIN_AGE_MS = 60 * 60 * 1000;
const REGISTRY = "perch-scratch";

export class ScratchPathError extends Error {
  constructor(code) { super(code); this.code = code; }
}

const lstatOrNull = (p) => { try { return lstatSync(p); } catch { return null; } };

/** A real directory (never a symlink); created mode 700 when missing and `create`. */
function realDir(path, { create }) {
  let st = lstatOrNull(path);
  if (!st && create) {
    try { mkdirSync(path, { mode: 0o700 }); } catch (e) { if (!e || e.code !== "EEXIST") throw new ScratchPathError("unsafe_directory"); }
    st = lstatOrNull(path);
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new ScratchPathError("unsafe_directory");
}

function checkIds(sessionDir, sid) {
  if (typeof sessionDir !== "string" || !isAbsolute(sessionDir) || !SID_RE.test(String(sid || ""))) throw new ScratchPathError("bad_id");
}

/** The folder path, in the same form the session dir is given in (what the bot sees). */
export function scratchPathFor(sessionDir, sid) {
  checkIds(sessionDir, sid);
  return join(sessionDir, ".pi", "scratch", sid);
}

/**
 * Make (or keep) the session's scratch folder. Returns { path, real }; throws
 * ScratchPathError ("bad_id", "unsafe_directory") for a bad id or a link at
 * `.pi`, `.pi/scratch` or `<sid>`. With `crowHome` and `botId`, also records
 * the folder in the gateway-owned registry (a failed record throws too: an
 * unrecorded folder would never be cleaned up).
 */
export function ensureScratch(sessionDir, sid, { crowHome = null, botId = null, log = (m) => console.log(m) } = {}) {
  const path = scratchPathFor(sessionDir, sid);
  const recorded = crowHome != null || botId != null;
  let recordFile = null;
  if (recorded) {
    // The record comes FIRST, so a folder never exists without one.
    let dir;
    try { dir = registryDir(crowHome, botId, { create: true }); } catch (e) {
      const st = crowHome ? lstatOrNull(String(crowHome)) : null;
      if (st && st.isSymbolicLink() && !warnedLinkedHome) {
        warnedLinkedHome = true;
        log("[perch] scratch folders are off: the Crow home is a symlink");
      }
      throw e;
    }
    recordFile = join(dir, sid + ".json");
    // A session whose world moved (a project move) leaves its old folder
    // behind: remove it through the same checked path before re-recording.
    const prev = readRecord(recordFile);
    if (prev && prev.sessionDir !== sessionDir) removeScratch(prev.sessionDir, sid);
    writeRecord(crowHome, botId, sid, sessionDir);
  }
  try {
    realDir(sessionDir, { create: false });
    realDir(join(sessionDir, ".pi"), { create: true });
    realDir(join(sessionDir, ".pi", "scratch"), { create: true });
    realDir(path, { create: true });
    const real = realpathSync(path);
    if (real !== join(realpathSync(sessionDir), ".pi", "scratch", sid)) throw new ScratchPathError("unsafe_directory");
    return { path, real };
  } catch (e) {
    if (recordFile) { try { unlinkSync(recordFile); } catch { /* gone */ } }
    throw e;
  }
}

/**
 * "Is a child working in this session's folder?" — answered by the Perch
 * engine, which registers itself here (perch-interactive.js, at load). A
 * caller outside the engine (bot delete) asks through this, so it never has
 * to import the engine and its side effects (that import installs the
 * process-wide bot-def store). No engine loaded in this process: nothing runs.
 */
let inUseProbe = null;
export function setScratchInUseProbe(fn) { inUseProbe = typeof fn === "function" ? fn : null; }
export function scratchInUseNow(sid) {
  try { return !!(inUseProbe && inUseProbe(String(sid))); } catch { return true; }
}

let warnedLinkedHome = false;
/** TEST ONLY: forget that the linked-home line was logged. */
export function _resetScratchWarningsForTest() { warnedLinkedHome = false; }

/**
 * Remove a session's scratch folder after the link checks. Never throws;
 * true when a folder was removed.
 */
export function removeScratch(sessionDir, sid) {
  try {
    const path = scratchPathFor(sessionDir, sid);
    realDir(sessionDir, { create: false });
    realDir(join(sessionDir, ".pi"), { create: false });
    realDir(join(sessionDir, ".pi", "scratch"), { create: false });
    realDir(path, { create: false });
    if (realpathSync(path) !== join(realpathSync(sessionDir), ".pi", "scratch", sid)) return false;
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch { return false; }
}

// ── the gateway-owned registry ──────────────────────────────────────────────

function registryDir(crowHome, botId, { create }) {
  if (!crowHome || !isAbsolute(String(crowHome)) || !BOT_ID_RE.test(String(botId || ""))) throw new ScratchPathError("bad_id");
  realDir(String(crowHome), { create: false });
  const root = join(String(crowHome), REGISTRY);
  realDir(root, { create });
  const dir = join(root, String(botId));
  realDir(dir, { create });
  return dir;
}

function writeRecord(crowHome, botId, sid, sessionDir) {
  const dir = registryDir(crowHome, botId, { create: true });
  const dest = join(dir, sid + ".json");
  const st = lstatOrNull(dest);
  if (st && !st.isFile()) throw new ScratchPathError("unsafe_destination");
  const tmp = join(dir, "." + randomBytes(8).toString("hex") + ".tmp");
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(JSON.stringify({ sessionDir }), "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } catch (e) {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
  closeSync(fd);
  try { renameSync(tmp, dest); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

function readRecord(file) {
  const st = lstatOrNull(file);
  if (!st || !st.isFile() || st.size > 8192) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v.sessionDir === "string" && isAbsolute(v.sessionDir) ? v : null;
  } catch { return null; }
}

/**
 * Remove the folder a recorded session owns, then its record (stop, archive).
 * Never throws; true when a folder was removed.
 */
export function removeScratchFor(crowHome, botId, sid) {
  try {
    if (!SID_RE.test(String(sid || ""))) return false;
    const dir = registryDir(crowHome, botId, { create: false });
    const file = join(dir, sid + ".json");
    const rec = readRecord(file);
    if (!rec) return false;
    const removed = removeScratch(rec.sessionDir, sid);
    // The record goes when its folder is gone (removed now, or never there).
    if (removed || !lstatOrNull(join(rec.sessionDir, ".pi", "scratch", sid))) { try { unlinkSync(file); } catch { /* gone */ } }
    return removed;
  } catch { return false; }
}

/**
 * Every recorded folder of a deleted bot (bot delete). A session in
 * `isRunning` (a child still working in it) is left for its stop or the next
 * boot sweep (its row is gone, so the sweep removes it). Never throws; the
 * count removed.
 */
export function removeScratchForBot(crowHome, botId, { isRunning = () => false } = {}) {
  let n = 0;
  try {
    const dir = registryDir(crowHome, botId, { create: false });
    for (const name of readdirSync(dir)) {
      const sid = name.endsWith(".json") ? name.slice(0, -5) : null;
      if (!sid || !SID_RE.test(sid)) continue;
      let running = true;
      try { running = !!isRunning(sid); } catch { running = true; }
      if (!running && removeScratchFor(crowHome, botId, sid)) n++;
    }
  } catch { /* nothing recorded */ }
  return n;
}

/**
 * The boot sweep: remove every recorded folder whose bot_sessions row (the
 * newest perch-live row for the sid) is stopped, archived or missing. A sid in
 * `isLive` (the engine's own live sessions) and a record younger than
 * SWEEP_MIN_AGE_MS are skipped. A row read that fails skips everything (never
 * "missing" by error). Never throws.
 *
 * @returns {Promise<{removed:number, kept:number, skipped:boolean}>}
 */
export async function sweepScratch({ crowHome, db, isLive = () => false, now = Date.now, log = (m) => console.log(m) } = {}) {
  const out = { removed: 0, kept: 0, skipped: false };
  let bots = [];
  try {
    const root = join(String(crowHome), REGISTRY);
    realDir(String(crowHome), { create: false });
    realDir(root, { create: false });
    bots = readdirSync(root).filter((b) => BOT_ID_RE.test(b));
  } catch { return out; }
  for (const botId of bots) {
    let dir, names;
    try { dir = registryDir(crowHome, botId, { create: false }); names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const sid = name.endsWith(".json") ? name.slice(0, -5) : null;
      if (!sid || !SID_RE.test(sid)) continue;
      if (isLive(sid)) { out.kept++; continue; }
      let st = null;
      try { st = statSync(join(dir, name)); } catch { continue; }
      if (now() - st.mtimeMs < SWEEP_MIN_AGE_MS) { out.kept++; continue; }
      let row;
      try {
        const r = await db.execute({
          sql: "SELECT status, archived_at FROM bot_sessions WHERE gateway_thread_id = ? AND kind = 'perch-live' ORDER BY id DESC LIMIT 1",
          args: [sid],
        });
        row = r && Array.isArray(r.rows) ? (r.rows[0] || null) : undefined;
      } catch { row = undefined; }
      if (row === undefined) { out.skipped = true; log("[perch] scratch sweep skipped: the session rows could not be read"); return out; }
      const ended = !row || row.status === "stopped" || (row.archived_at != null && row.archived_at !== "");
      if (!ended) { out.kept++; continue; }
      if (removeScratchFor(crowHome, botId, sid)) out.removed++;
      else {
        // A record whose folder is already gone still goes.
        const rec = readRecord(join(dir, name));
        if (!rec || !lstatOrNull(join(rec.sessionDir, ".pi", "scratch", sid))) { try { unlinkSync(join(dir, name)); } catch { /* gone */ } }
      }
    }
  }
  if (out.removed) log("[perch] scratch sweep removed " + out.removed + " folder(s)");
  return out;
}

// ── size ────────────────────────────────────────────────────────────────────

/**
 * Bounded lstat-only walk: total bytes of regular files and the entry count,
 * stopping at `limitBytes` or `maxEntries` (capped: true). Links are counted
 * as entries, never followed. A missing folder reads as empty.
 *
 * @returns {Promise<{bytes:number, entries:number, capped:boolean}>}
 */
export async function scratchUsage(dir, { limitBytes = SCRATCH_WALK_BYTES, maxEntries = SCRATCH_WALK_ENTRIES } = {}) {
  const out = { bytes: 0, entries: 0, capped: false };
  // The root itself: a link (or anything but a directory) reads as empty, never walked.
  let rootSt = null;
  try { rootSt = await lstat(dir); } catch { rootSt = null; }
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return out;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let handle;
    try { handle = await opendir(d); } catch { continue; }
    try {
      // One entry per read: the cap applies inside a directory, never after a whole listing.
      for await (const ent of handle) {
        if (out.entries >= maxEntries || out.bytes >= limitBytes) { out.capped = true; return out; }
        out.entries++;
        const p = join(d, ent.name);
        let st;
        try { st = await lstat(p); } catch { continue; }
        if (st.isDirectory()) stack.push(p);
        else if (st.isFile()) out.bytes += st.size;
      }
    } catch { /* a folder that vanished mid-walk */ } finally {
      try { await handle.close(); } catch { /* closed by the iterator */ }
    }
  }
  if (out.entries >= maxEntries || out.bytes >= limitBytes) out.capped = true;
  return out;
}

/** Over the warning line: past SCRATCH_WARN_BYTES, or the walk hit a cap. */
export const scratchOver = (u) => !!u && (u.capped || u.bytes > SCRATCH_WARN_BYTES);

// ── prompt ──────────────────────────────────────────────────────────────────

/** The Perch-owned system-prompt section naming the folder (bot-facing, EN). */
export function scratchPromptText(scratchPath, outputsPath, { over = false } = {}) {
  let text = "Scratch folder for your own working files (the owner does not see these): " + scratchPath +
    ". Put anything the owner should see in " + outputsPath + ".";
  if (over) text += "\n" + SCRATCH_WARN_TEXT;
  return text;
}

