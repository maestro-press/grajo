/**
 * The close-time applier (spec §5.8): every 15 s, for each file with pending / unknown_after_claim changes (or live
 * changes not yet checked against the saved file): stat it; if it is unlocked AND ONLYOFFICE `info` lists nobody in
 * the session (checked even when unlocked — the connector locks only after the editor fetched the file; a key it
 * still caches with `users: []` after the last viewer left is NOT a session once seen twice ≥ EMPTY_CONFIRM_MS apart
 * with the same key and etag), verify live-applied
 * changes, then apply the waiting ones in seq order. Any lock (a person's, a live session, or a phone viewing it)
 * → nothing happens; a stale editor lock → one notification. Runs in the gateway only (one applier per host). A
 * second applier on the same crow.db (an orphan or overlapping gateway) is still safe: every transition is a CAS,
 * a close-time claim carries this process's APPLIER_ID and a lease, every later transition is owner-checked (a lost
 * final CAS reports `skipped`, never a second notification), and recoverStranded only takes rows whose lease ran out.
 *
 * The same tick is the only place Crow ever learns a document's editor session ENDED, so it is also where an
 * ONLYOFFICE-saved .docx/.xlsx/.pptx is made Word-compatible (queue/word-repack.js), just before any queued change is
 * applied — but only for a file this worker actually saw held by an editor.
 */
import { stat, getFile, resolveRef } from "../nc/dav.js";
import { splitPath } from "../nc/paths.js";
import { docSession } from "../nc/onlyoffice.js";
import { MAX_EDIT_BYTES } from "../write-protocol.js";
import { filesWithWork, nextApplicable, releaseExpiredLeases, expireOld, recoverStranded, get, setPath } from "./store.js";
import { applyQueued, verifyLive, failQueued } from "./apply.js";
import { notifyChange } from "./notify.js";
import { repackOnClose, beginRepackTick } from "./word-repack.js";

async function statFile(cfg, db, f) {
  try { return await stat(cfg, splitPath(f.path)); }
  catch (e) {
    if (e.code !== "not_found") throw e;
    // renamed or moved since it was queued: find it again by id and keep the rows in step
    const segs = await resolveRef(cfg, { file_id: Number(f.file_id) });
    const e2 = await stat(cfg, segs);
    if (Number(e2.fileId) !== Number(f.file_id)) throw e;
    await setPath(db, f.file_id, e2.path);
    return e2;
  }
}

const staleNotified = new Set();
/** fileId → {sig: key+etag, at}: the first tick that saw a known key with no users on an unlocked file. */
const emptySeen = new Map();
export const EMPTY_CONFIRM_MS = 10000;
/**
 * fileId → the etag of a file this worker has SEEN held by an editor session (an editor lock or a live session). It is
 * the memory that lets a later tick say "that session ended, and ONLYOFFICE saved this file"; a close this process
 * never saw open is never treated as a close (see queue/word-repack.js). Bounded: ids and etags, never content.
 */
const seenOpen = new Map();
export const SEEN_OPEN_MAX = 256;
/** Remember (or refresh) one file's "seen held by an editor" entry, oldest first out beyond SEEN_OPEN_MAX. */
function noteSeenOpen(fileId, etag) {
  const k = String(fileId);
  seenOpen.delete(k); seenOpen.set(k, etag);
  for (const old of seenOpen.keys()) { if (seenOpen.size <= SEEN_OPEN_MAX) break; seenOpen.delete(old); }
}

/**
 * M5 — an ATTACHED instance has no editor secret (ops/attach.sh keeps live co-editing on the first
 * instance), so the session check itself answers `not_available` and a queued change here can never be
 * applied: reading that answer as "a session is live" left the row waiting out the 7-day expiry, and the
 * owner was never told. Each row is failed once, through the same failure path every other failure takes
 * (state `failed`, one line per row, the usual notification), and the file is not touched.
 * Under the stopgap that path is the sealed one (queue/store.js `cas` via queue/apply.js `failQueued`): the same
 * gates `applyQueued` runs (verifyRow, the terminal record) decide first, a row that does not verify is refused by the
 * queue itself (`failed: unsealed`, its own line and notice) and this loop leaves it alone, and an over-age row takes
 * the queue's ordinary EXPIRED end state — noticed here like every other expiry, never as "cannot apply here".
 */
async function failUnapplicable(db, fileId) {
  const rows = (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE file_id=? AND state IN ('pending','unknown_after_claim') ORDER BY seq", args: [fileId] })).rows;
  for (const row of rows) {
    const out = await failQueued(db, row, "not_available", { message_for_user: "live co-editing is not available on this Crow, so the change cannot be applied here" });
    if (out.state === "expired") { await notifyChange(db, await get(db, row.id), "expired"); continue; } // over-age: the queue's own 7-day end state
    if (out.state !== "failed") continue; // another applier settled it meanwhile: its winner reports it
    console.warn(`[workspace] attached: queued change ${row.id} cannot apply here (no editor secret)`);
    await notifyChange(db, await get(db, row.id), "failed", out);
  }
}

/**
 * One file's editor session, with "this attached instance has no editor secret" reported as what it is
 * (`not_available`) instead of being swallowed by the callers' `catch`. Every other error still reaches
 * them unchanged, so the lock/session handling below is exactly as it was.
 */
async function sessionOf(cfg, db, fileId) {
  try { return await docSession(cfg, fileId); }
  catch (err) {
    if (cfg.attached && err && err.code === "not_available") {
      await failUnapplicable(db, fileId);
      return { live: true, known: true, unavailable: true };
    }
    throw err;
  }
}

async function notifyStaleOnce(db, fileId) {
  if (staleNotified.has(fileId)) return; staleNotified.add(fileId);
  const r = (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE file_id=? AND state='pending' ORDER BY seq LIMIT 1", args: [fileId] })).rows[0];
  if (r) await notifyChange(db, r, "failed", { message_for_user: "the file is still marked open in the editor but nobody is editing it; its owner can Unlock it in Workspace (⋯ → Unlock), then the change applies" });
}

/** One file, session already known to be over: verify live changes, then apply waiting ones in seq order. */
export async function processFile(ctx, db, f) {
  const lives = (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE file_id=? AND state='applied_live' AND verified=0 ORDER BY seq", args: [f.file_id] })).rows;
  if (lives.length) {
    const { bytes } = await getFile(ctx.getConfig(), splitPath(lives[0].path), { maxBytes: MAX_EDIT_BYTES });
    for (const r of lives) {
      const out = await verifyLive(db, r, bytes); // reads only: the bytes stay current for every row
      if (out.state === "failed") await notifyChange(db, await get(db, r.id), "failed", out);
      else if (out.state === "expired") await notifyChange(db, await get(db, r.id), "expired"); // over-age, not unconfirmed
    }
  }
  for (let row = await nextApplicable(db, f.file_id); row; row = await nextApplicable(db, f.file_id)) {
    const r = await applyQueued(ctx, db, row);
    if (r.state === "skipped" || r.state === "pending") break;
    await notifyChange(db, await get(db, row.id), r.state, r);
  }
}

export function makeTick({ db, getConfig, clock }) {
  return async function tick() {
    const cfg = getConfig(); const ctx = Object.freeze({ getConfig, clock });
    beginRepackTick(); // this tick's repack budget (queue/word-repack.js: REPACK_PER_TICK_MAX files, one at a time)
    await releaseExpiredLeases(db, clock.now());
    await recoverStranded(db, clock.now()); // an applier that died mid-apply: lease run out → unknown_after_claim
    for (const id of await expireOld(db, clock.now())) await notifyChange(db, await get(db, id), "expired");
    const work = await filesWithWork(db);
    for (const id of emptySeen.keys()) if (!work.some((f) => String(f.file_id) === String(id))) emptySeen.delete(id);
    for (const f of work) {
      try {
        const e = await statFile(cfg, db, f);
        if (e.lock) {
          // an editor lock is a session in progress: when it ends, its saved file may need the Word-compatibility repack
          if (e.lockType === 1) noteSeenOpen(f.file_id, e.etag);
          // stale = the document server forgot the key (`known`); a cached key with no users is the post-close save
          if (e.lockType === 1) { const s = await sessionOf(cfg, db, e.fileId).catch(() => ({ known: true })); if (!s.known) await notifyStaleOnce(db, f.file_id); }
          continue; // any lock: wait (a person's lock, a live session — also a phone viewing it — or a stale one)
        }
        staleNotified.delete(f.file_id);
        // unknown → treat as open. `live` needs a user in the session: a key ONLYOFFICE keeps cached after a
        // view-only session closed (error 0, users []) on an UNLOCKED file is over, and the change applies —
        // but only once that same picture (same key, same etag, still no users) was seen on an earlier tick at least
        // EMPTY_CONFIRM_MS ago. An editor whose connection blipped (users [] for a moment, edits not yet saved) is
        // back in `users` or has saved (new etag) by then; the connector's lock is not the only safeguard.
        const s = await sessionOf(cfg, db, e.fileId).catch(() => ({ live: true }));
        if (s.live) { emptySeen.delete(f.file_id); noteSeenOpen(f.file_id, e.etag); continue; }
        if (s.known) {
          noteSeenOpen(f.file_id, e.etag); // a session exists (cached key, nobody in it): it ended here
          const seen = emptySeen.get(f.file_id), sig = `${s.key}\u0000${e.etag}`;
          if (!seen || seen.sig !== sig) { emptySeen.set(f.file_id, { sig, at: clock.now() }); continue; }
          if (clock.now() - seen.at < EMPTY_CONFIRM_MS) continue;
        }
        emptySeen.delete(f.file_id);
        // The session is over. ONLYOFFICE saved the file itself (Crow never sees that callback), so its container may
        // need the standard one desktop Word reads — before any queued change is applied, and only if we actually saw
        // this file held by an editor (a close we never saw open cannot be observed as a close). The checks are
        // serialized and capped per tick (queue/word-repack.js), so a file over the cap is left ENTIRELY for a later
        // tick — "seen open" and its queued work both kept, since the repack has to come before that write.
        if (seenOpen.has(String(f.file_id))) {
          let later = false;
          try { later = (await repackOnClose(cfg, { db, clock }, { file_id: f.file_id, path: e.path })).skipped === "later"; }
          catch (err) { console.warn(`[workspace] repack: file ${f.file_id}: ${err?.code || "error"}`); }
          if (later) continue;
          seenOpen.delete(String(f.file_id));
        }
        await processFile(ctx, db, { file_id: f.file_id, path: e.path });
      } catch (err) { console.warn(`[workspace] queue: file ${f.file_id}: ${err.code || ""} ${err.message}`); }
    }
  };
}

let running = null;
/** Idempotent per process: a second call returns the running worker's stop(). Recovers stranded rows (expired leases) at start and on every tick. */
export function startQueueWorker({ db, getConfig, clock, intervalMs = 15000 }) {
  if (running) return running;
  const tick = makeTick({ db, getConfig, clock }); let busy = false;
  const recovered = recoverStranded(db, clock.now()).catch((e) => console.warn(`[workspace] queue recover: ${e.message}`));
  const t = setInterval(() => {
    if (busy) return; busy = true;
    recovered.then(() => tick()).catch((e) => console.warn(`[workspace] queue tick: ${e.message}`)).finally(() => { busy = false; });
  }, intervalMs);
  t.unref?.();
  const stop = () => { clearInterval(t); if (running === stop) running = null; };
  running = stop; return stop;
}
export { recoverStranded };
