/**
 * Word compatibility of ONLYOFFICE-saved files, on the close-time rail (spec §5.8 neighbour).
 *
 * READ THIS BEFORE ASSUMING A PERSON'S SAVE IS REPACKED: it is NOT, by this module, in this PR. This rail only looks
 * at files with QUEUE ACTIVITY — a file a Crow tool has already touched (a queued change, or one the plugin applied
 * live), and whose editor session the worker therefore watched end. A person who opens a document in ONLYOFFICE, saves
 * it and closes it in the ordinary way leaves no queue activity at all, so nothing here ever sees that close and the
 * bytes stay exactly as ONLYOFFICE wrote them (desktop Word still refuses them). The real trigger for those saves is
 * the planned Nextcloud edit webhook, which is not built yet; until it lands, this module fixes the files Crow itself
 * has had business with.
 *
 * ONLYOFFICE saves straight into Nextcloud — Crow never receives its save callback — so a document's saved bytes
 * are ONLYOFFICE's own zip container, which desktop Word refuses ("unreadable content"). Crow's own writes already
 * come back standard (ooxml/zip.js → ooxml/repack.js), so this module is only for the bytes ONLYOFFICE wrote itself:
 * when the close-time applier sees an editor session it had watched END (the worker's own close signal: the file is
 * unlocked and the document server lists nobody), and no queued change is going to write the file, it downloads the
 * file, asks `needsRepack`, and writes `repack(bytes)` back as ONE new version "Crow: made Word-compatible".
 *
 * Rules that keep it safe:
 *  - never while a queued change is waiting for that file (its own write is standard already; two versions for one
 *    close would be pointless, and a change that then fails must leave the file exactly as the person saved it);
 *  - never when the file is open, locked or moved on: the write goes through write-protocol.js with If-Match on the
 *    etag just read and `ifOpen: "skip"`, so a re-opened editor or a newer save means nothing is written, one log
 *    line, never forced;
 *  - at most once per (file, etag) — a second observation of the same bytes does nothing;
 *  - never for a file that breaks a cap or carries a part name Crow never writes back (`repackRefusal`: entered once,
 *    total, per-entry and per-XML-part sizes, the compression-ratio signature, the compressed size each entry
 *    declares, its local header, its data range (never shared with another entry), and
 *    `__proto__`/`constructor`/`prototype`/traversal names, all judged from the container WITHOUT inflating): one log
 *    line and the file is left as it is, so a zip bomb dropped in the drive costs this process no memory;
 *  - ONE check at a time, process-wide, and at most `REPACK_PER_TICK_MAX` of them per worker tick: every check holds a
 *    whole document's bytes, so a close hook that saw twenty files end in one tick must not stack twenty of them. A
 *    file over the per-tick cap is answered `{skipped: "later"}` before anything is read — the worker keeps its "seen
 *    open" memory and hands it over on a later tick, ahead of any queued change for it (the repack must come first);
 *  - OFF with WORKSPACE_REPACK_FOR_WORD=0.
 */
import { getFile } from "../nc/dav.js";
import { splitPath } from "../nc/paths.js";
import { MAX_EDIT_BYTES, withFileWrite } from "../write-protocol.js";
import { needsRepack, repack, repackRefusal } from "../ooxml/repack.js";
import { awaitsWrite } from "./store.js";

/** The version label Crow writes for such a version: `${label}: ${summary}`. */
export const REPACK_LABEL = "Crow";
export const REPACK_SUMMARY = "made Word-compatible";
export const REPACK_EXT_RE = /\.(docx|xlsx|pptx)$/i;

/** fileId → the etag already handled (repacked, or found standard): at most one look per (file, etag) per process. */
const handled = new Map();

/**
 * How many files one worker tick may repack-check. Small on purpose: a check downloads and re-writes a whole document,
 * so a tick that saw a dozen sessions end at once does the first few and leaves the rest to the ticks that follow.
 */
export const REPACK_PER_TICK_MAX = 3;

/** This tick's remaining budget (reset by `beginRepackTick`, called by the worker at the top of every tick). */
let perTickLeft = REPACK_PER_TICK_MAX;
/** The process-wide chain every check runs on: the next check starts only once the previous one settled. */
let chain = Promise.resolve();

/**
 * TEST HOOK — how the checks actually ran (never read by the code below; `resetRepackStats()` then assert):
 * `checks` entered the serialized region, `inFlight`/`peak` are the concurrency (peak must stay 1), `deferred` is how
 * many files were answered `{skipped: "later"}` for the per-tick cap.
 */
export const repackStats = { checks: 0, inFlight: 0, peak: 0, deferred: 0 };
export function resetRepackStats() { repackStats.checks = 0; repackStats.inFlight = 0; repackStats.peak = 0; repackStats.deferred = 0; }

/** A worker tick starts: this tick may repack-check up to `REPACK_PER_TICK_MAX` files. */
export function beginRepackTick() { perTickLeft = REPACK_PER_TICK_MAX; }

/**
 * Run `fn` after every check this process already started, whatever its outcome: ONE repack check at a time. The chain
 * itself never rejects (a failed check must not swallow the next one); the caller still sees its own result/error.
 */
function serialize(fn) {
  const run = chain.then(async () => {
    repackStats.checks += 1; repackStats.inFlight += 1;
    repackStats.peak = Math.max(repackStats.peak, repackStats.inFlight);
    try { return await fn(); } finally { repackStats.inFlight -= 1; }
  });
  chain = run.then(() => {}, () => {});
  return run;
}

const logSkip = (f, why) => console.warn(`[workspace] repack: file ${f.file_id}: ${why}; left as it is`);

/**
 * The close of one editor session, for one file. `cfg` is the caller's config (already read this tick) and
 * `f` is {file_id, path}. Returns {repacked: true, version_id, path} when a version was written, else {skipped: why}
 * — `"later"` when this tick's budget is spent (nothing was read; call again on a later tick).
 * Never throws for a "not now" (a locked/re-opened file, a read-only share, a standard file): the tick goes on.
 */
export async function repackOnClose(cfg, { db, clock }, f) {
  if (!cfg.repackForWord) return { skipped: "off" };
  if (!REPACK_EXT_RE.test(String(f.path || ""))) return { skipped: "type" };
  // At most REPACK_PER_TICK_MAX files per tick: over that, the caller keeps the file for a later tick.
  if (perTickLeft <= 0) { repackStats.deferred += 1; return { skipped: "later" }; }
  perTickLeft -= 1;
  return serialize(() => checkOne(cfg, { db, clock }, f));
}

/** One file's check, already inside the process-wide queue and its tick's budget. */
async function checkOne(cfg, { db, clock }, f) {
  // A queued change will write this file through the write protocol, whose output is already standard.
  if (await awaitsWrite(db, f.file_id)) return { skipped: "queued" };
  const key = String(f.file_id);
  const segs = splitPath(f.path);
  let got;
  try { got = await getFile(cfg, segs, { maxBytes: MAX_EDIT_BYTES }); }
  catch (err) { logSkip(f, `could not read it (${err?.code || "error"})`); return { skipped: "read" }; }
  if (handled.get(key) === got.etag) return { skipped: "done" };
  handled.set(key, got.etag);
  // Over any cap (or a part name Crow never writes back): never repacked, one line, the file the uploader saved stays.
  const refusal = repackRefusal(got.bytes);
  if (refusal) { logSkip(f, `over the limits (${refusal.code}): ${refusal.message}`); return { skipped: "over_limits" }; }
  if (!needsRepack(got.bytes)) return { skipped: "standard" };
  try {
    // One version, If-Match on the etag just read: a re-opened or re-locked file refuses here and is left alone.
    const out = await withFileWrite(cfg, segs, async (bytes) => {
      // These are the bytes being written (they may have changed since the read above): the same guard, one line.
      const later = repackRefusal(bytes);
      if (later) { logSkip(f, `over the limits (${later.code}): ${later.message}`); return { changed: 0 }; }
      return needsRepack(bytes) ? { bytes: repack(bytes), changed: 1, summary: REPACK_SUMMARY } : { changed: 0 };
    }, { ifOpen: "skip", label: REPACK_LABEL, labelBefore: false, clock });
    if (!out.changed) return { skipped: "standard" };
    return { repacked: true, path: out.path, file_id: out.file_id, version_id: out.version_id };
  } catch (err) {
    logSkip(f, `not now (${err?.code || "error"})`);
    return { skipped: "busy" };
  }
}