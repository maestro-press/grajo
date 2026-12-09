/**
 * Pre-listen boot for the `artifact:trust` family (lane B hole 1): record the OWNER-MADE and
 * OWNER-APPROVED versions and the OWNER-CREATED titles, ONCE, and write the era marker.
 *
 * WHY ONCE. Before this release a version's own columns decided trust, so an install's existing clean
 * rows carry no host record. The first boot after the deploy records the rows as they stand: that is
 * the trust-on-first-use window the design states (a forgery made between the deploy and this boot
 * cannot be detected). From then on the marker says "converted" and the columns can only TAINT — a
 * clean answer needs a verified entry in `<CROW_HOME>/secrets/artifact-trust.json`
 * (`servers/shared/artifact-trust-record.js`, reached by every reader through its seam).
 *
 * IMPORTING THIS MODULE INSTALLS THE RECORD INTO THE SEAM for this process, so the gateway's own saves,
 * approvals and reads use it. A process that imports the store without this boot (a test) writes no
 * record: the store is bundle code and must never hold the key itself.
 *
 * IDEMPOTENT AND NEVER FATAL: an existing marker that says "converted" (this family is done) or
 * "pre-era" (the suite's scratch home, which the converter never writes) means "nothing to do".
 * "absent" and "failed" are RETRIED on the next boot — the record write is idempotent, so a retry only
 * ever re-proves the same owner-made/approved rows. An UNREADABLE marker is NOT a conversion: it is
 * treated exactly like "converting" (cross-review L2). A marker that exists and cannot be read may be
 * one a bot wrote (or one a bot damaged after a boot began), so re-running the version/title half would
 * re-bless rows forged since; the boot only finishes the session/round copies and writes "converted",
 * which is taint-only and idempotent. A failure logs one line, writes "failed" and leaves the record
 * alone: unrecorded rows then read TAINTED (fail closed) until a boot succeeds. Nothing is deleted, and
 * nothing is ever marked clean on a guess.
 *
 * A RETRY NEVER RE-CONVERTS. The marker says "converting" from the moment just BEFORE the first
 * version/title entry write: a boot that dies after that point (a crash, a killed process, a write
 * that failed half way) leaves "converting" behind, and the next boot only FINISHES the session/round
 * copies and writes "converted" — it records no version and no title again, because the rows it would
 * read are rows a bot could have forged in between (it has crow.db read-write). "failed" is written
 * only when no entry write was attempted (the row read or the record file itself was the problem), so
 * a plain retry of that boot still converts normally.
 *
 * THE SESSION LEDGER (review rev 3) is copied here too, once: every `artifact_session_taint` row is a
 * `session` entry, and every (bot, thread) pair of a round the columns call untrusted (or that
 * produced a tainted version) is a `round` entry — the kind `isLocked` reads (rev 3b's D23 split).
 * A bot that deletes those rows after this boot gains nothing: the ledger's entries are append-only
 * and the save-time judgement reads them (bundles/artifacts/server/trust.js).
 *
 * WHAT COUNTS AS EVIDENCE (review round 4). A version's own trust columns are bot-writable, so "the
 * column reads clean" is NOT evidence for a row a bot wrote: the converter records a VERSION only
 * when it is OWNER-MADE (`made_by_bot` IS NULL and its taint flag is 0) or OWNER-APPROVED (its taint
 * was cleared by the owner), and a TITLE only for an artifact the owner created (`created_by_bot` IS
 * NULL). A bot-made version that reads clean today is deliberately NOT recorded: it reads TAINTED
 * after this boot until the owner Approves it, which is what writes the proof.
 */
import { readArtifactTrustEraState, artifactTrustEraPath, forgetArtifactTrustEraCache, filesDigest, sourceDigest } from "../../shared/artifact-trust.js";
import { pruneArtifactTrustRecord, recordCleanEntries, recordSessionTaints, recordRoundTaints, ensureArtifactTrustRecord, readArtifactTrustRecord } from "../../shared/artifact-trust-record.js";
import { writeBotDefEraState } from "../../shared/bot-def-mac.js";

/**
 * Drop the entries no live row can match any more (a pruned version, a deleted artifact). Runs on
 * EVERY boot, after the era work: the record is rewritten on each save and its size cap is a
 * fail-closed cliff, so it must not grow with the store's history. Never fatal.
 */
async function pruneRecord(db, log) {
  try {
    const versions = (await db.execute({ sql: "SELECT artifact_id, n FROM artifact_versions", args: [] })).rows || [];
    const artifacts = (await db.execute({ sql: "SELECT id FROM artifacts", args: [] })).rows || [];
    const res = pruneArtifactTrustRecord({
      versions: versions.map((v) => `${v.artifact_id}#${Number(v.n)}`),
      artifacts: artifacts.map((a) => String(a.id)),
    });
    if (res.prunedVersions || res.prunedTitles) {
      log.log?.(`[artifact-trust] pruned ${res.prunedVersions} dead version entr${res.prunedVersions === 1 ? "y" : "ies"} and ${res.prunedTitles} title entr${res.prunedTitles === 1 ? "y" : "ies"}`);
    }
    return res;
  } catch (err) {
    // No artifacts tables (the bundle is not installed) or an unreadable store: nothing to prune.
    if (!/no such table/i.test(String(err?.message || ""))) {
      log.warn?.(`[artifact-trust] the record could not be pruned (${err?.code || err?.message || err}).`);
    }
    return { prunedVersions: 0, prunedTitles: 0 };
  }
}

/** The era writer is bot-def-mac's hardened file writer, pointed at this family's own marker. */
function writeEra(state, reason) {
  return writeBotDefEraState(state, { reason }, { eraStatePath: artifactTrustEraPath() });
}

/** A `thread_ids_json` column read leniently: a broken value contributes no thread (never throws). */
function threadIdsOf(json) {
  try {
    const ids = JSON.parse(json || "[]");
    return Array.isArray(ids) ? ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
  } catch { return []; }
}

/**
 * Copy the DB's SESSION taint into the host ledger, ONCE (this runs only on the converting boot).
 * `artifact_session_taint` is the D22 record (a chat read outside text): kind `session`.
 *
 * An OLD schema (a missing table) skips this source with one warning — the era still converts, so a
 * legacy install is never left with every artifact tainted by an upgrade. Failing the whole boot
 * there would be the wrong direction.
 *
 * @returns {number} how many pairs were copied.
 */
async function copySessionTaint(db, log) {
  const pairs = new Map();
  const add = (botId, threadId) => {
    if (botId == null || botId === "" || threadId == null || threadId === "") return;
    pairs.set(`${botId}\u0000${threadId}`, [String(botId), String(threadId)]);
  };
  try {
    const { rows } = await db.execute({ sql: "SELECT bot_id, thread_id FROM artifact_session_taint", args: [] });
    for (const r of rows || []) add(r.bot_id, r.thread_id);
  } catch (err) {
    const why = String(err?.message || "");
    if (!/no such (table|column)/i.test(why)) throw err;
    log.warn?.(`[artifact-trust] the session taint copy skipped artifact_session_taint (${why}).`);
  }
  if (!pairs.size) return 0;
  const res = recordSessionTaints([...pairs.values()]);
  log.log?.(`[artifact-trust] ${pairs.size} session taint pair(s) copied to the host ledger (${res.written} newly written)`);
  if (res.error) log.error?.(`[artifact-trust] the session taint ledger could not be written (${res.error}); sessions read tainted until it can.`);
  return pairs.size;
}

/**
 * Copy the DB's UNTRUSTED-ROUND pairs into the host ledger as kind `round`, ONCE. Two sources, because
 * either alone leaves a hole: every round the columns call untrusted (its own `bot_id` × every thread
 * id it was sent to), and every round that produced a version the columns call tainted (a bot that
 * zeroed its rounds would otherwise start clean). A missing table/column skips only that source.
 *
 * THREE ids per round, because they are three DIFFERENT id spaces (cross-review H1): the artifact's
 * COMMENT-thread ids, the PERCH chat the round was delivered to (`session_id`) and the chat it was
 * targeted at (`target_thread`). Only the last two are session pairs the readers ask about; copying
 * just the comment-thread ids left an untrusted round's own chat unlocked once its row was zeroed.
 * @returns {number} how many pairs were copied.
 */
async function copyRoundTaint(db, log) {
  const pairs = new Map();
  const add = (botId, threadId) => {
    if (botId == null || botId === "" || threadId == null || threadId === "") return;
    pairs.set(`${botId}\u0000${threadId}`, [String(botId), String(threadId)]);
  };
  const source = async (label, sql) => {
    try {
      const { rows } = await db.execute({ sql, args: [] });
      for (const r of rows || []) {
        for (const tid of threadIdsOf(r.thread_ids_json)) add(r.bot_id, tid);
        add(r.bot_id, r.session_id);
        add(r.bot_id, r.target_thread);
      }
    } catch (err) {
      const why = String(err?.message || "");
      if (!/no such (table|column)/i.test(why)) throw err;
      log.warn?.(`[artifact-trust] the round taint copy skipped ${label} (${why}).`);
    }
  };
  await source("untrusted rounds", "SELECT bot_id, thread_ids_json, session_id, target_thread FROM artifact_rounds WHERE untrusted_input IS NULL OR untrusted_input <> 0");
  await source("tainted versions' rounds", `SELECT r.bot_id, r.thread_ids_json, r.session_id, r.target_thread FROM artifact_rounds r
             WHERE r.id IN (SELECT round_id FROM artifact_versions
                             WHERE round_id IS NOT NULL
                               AND (untrusted_input IS NULL OR untrusted_input <> 0)
                               AND (trust_cleared_at IS NULL OR trust_cleared_at = ''))`);
  if (!pairs.size) return 0;
  const res = recordRoundTaints([...pairs.values()]);
  log.log?.(`[artifact-trust] ${pairs.size} untrusted-round pair(s) copied to the host ledger (${res.written} newly written)`);
  if (res.error) log.error?.(`[artifact-trust] the round taint ledger could not be written (${res.error}); rounds read locked until it can.`);
  return pairs.size;
}

/**
 * The SECOND half of a conversion: the session/round taint copies, the marker and the upkeep. Shared by
 * a fresh conversion and by a retry after a boot died between the "converting" write and "converted"
 * — which is exactly why it never records a version or a title: that half happens once (see
 * `runArtifactTrustEraBoot`). A throw here leaves the marker as it was, so the retry simply runs again.
 * @returns {Promise<{sessions: number, rounds: number}>}
 */
async function finishConversion(db, log, { resumed }) {
  // The session ledger is copied BEFORE the marker: a bot that deletes its taint rows between this
  // boot and the next one gains nothing, because the ledger already holds them. Session entries and
  // round entries are SEPARATE kinds (rev 3b): only a round LOCKS a chat. Both copies skip pairs the
  // ledger already lists, so running them again after a crash adds nothing and loses nothing.
  const sessions = await copySessionTaint(db, log);
  const rounds = await copyRoundTaint(db, log);
  writeEra("converted", resumed ? "finished a conversion a previous boot had already begun" : "conversion complete");
  forgetArtifactTrustEraCache();
  await pruneRecord(db, log);
  return { sessions, rounds };
}

/**
 * @param {{db: object, log?: object}} o
 * @returns {Promise<{state: string, versions?: number, titles?: number, recorded?: number, reason?: string}>}
 *   never throws for an expected failure (a missing artifacts table is "nothing to convert").
 */
export async function runArtifactTrustEraBoot({ db, log = console } = {}) {
  if (!db) throw new TypeError("runArtifactTrustEraBoot needs a crow.db client");
  const era = readArtifactTrustEraState().state;
  // Already converted: no row is ever re-proven here (a later forgery must stay unproven); only the
  // upkeep of entries no live row can match runs on every boot.
  if (era === "converted") {
    // A converted home must hold a readable ledger. Nothing is repaired here — starting a ledger over
    // would forget taint the DB rows no longer carry — but the operator gets one loud line saying
    // exactly what is tainted and which file to restore.
    const rec = readArtifactTrustRecord();
    if (rec.unusable) {
      log.error?.(`[artifact-trust] the trust record is ${rec.unusable} (${rec.path}): every version, title and session reads TAINTED until that file is restored from a backup.`);
    }
    await pruneRecord(db, log);
    return { state: era };
  }
  if (era === "pre-era") return { state: era };
  // A previous boot began the conversion and never finished it: the entry writes are OVER (a retry
  // would re-read rows a bot may have forged since), and only the copies and the marker remain. An
  // UNREADABLE marker (cross-review L2) is the same answer for the same reason: the file exists, so
  // this home is past its pre-record era, and nothing about it can be re-proven. The copies are
  // taint-only and idempotent, and the marker writer moves an unreadable file to "converted".
  if (era === "converting" || era === "unreadable") {
    const resumedFromUnreadable = era === "unreadable";
    try {
      const done = await finishConversion(db, log, { resumed: true });
      log.log?.(resumedFromUnreadable
        ? "[artifact-trust] the era marker could not be read: recorded NO version or title (they read tainted until the owner Approves them) and wrote \"converted\""
        : "[artifact-trust] finished the conversion a previous boot began; no version or title was recorded again");
      return { state: "converted", resumed: true, sessions: done.sessions, rounds: done.rounds };
    } catch (err) {
      const reason = String(err?.code || err?.message || err);
      log.error?.(`[artifact-trust] the interrupted conversion could not be finished (${reason}); clean versions read tainted.`);
      forgetArtifactTrustEraCache();
      return { state: "converting", reason };
    }
  }
  let versions = [];
  let titles = [];
  let converting = false;
  try {
    try {
      // Owner-made (never a bot's row) or owner-approved: nothing a bot wrote is blessed here.
      ({ rows: versions } = await db.execute({
        sql: `SELECT artifact_id, n, content_hash, files_json, source_json, trust_cleared_at
                FROM artifact_versions
               WHERE (made_by_bot IS NULL AND untrusted_input = 0) OR (trust_cleared_at IS NOT NULL AND trust_cleared_at <> '')`,
        args: [],
      }));
      ({ rows: titles } = await db.execute({
        sql: "SELECT id, title FROM artifacts WHERE created_by_bot IS NULL AND title_tainted = 0 AND deleted_at IS NULL",
        args: [],
      }));
    } catch (err) {
      // No artifacts tables on this instance (the bundle was never installed): there is nothing to
      // convert, and a later install's writers record their own saves.
      if (!/no such table/i.test(String(err?.message || ""))) throw err;
      versions = [];
      titles = [];
    }
    // The ledger must be READABLE before the marker can say "converted": post-era a missing file
    // proves nothing, and a home with nothing recorded yet would otherwise have no file at all.
    if (!ensureArtifactTrustRecord()) {
      log.error?.("[artifact-trust] the record file could not be created; clean versions and sessions read tainted until it can.");
      writeEra("failed", "record file could not be created");
      forgetArtifactTrustEraCache();
      return { state: "failed", reason: "record_unavailable" };
    }
    // THE MARKER GOES FIRST, BEFORE the first version/title entry. From here on the conversion may
    // have written something, so a boot that dies below must never be re-run as a conversion: it
    // leaves "converting", and the next boot only finishes the copies (see the header). The writer
    // refuses to move a marker that already says "converted" — and then this boot records NOTHING.
    if (writeEra("converting", `recording ${(versions || []).length} version(s) and ${(titles || []).length} title(s)`) === false) {
      log.error?.("[artifact-trust] the era marker already says \"converted\": this boot records no version and no title.");
      const done = await finishConversion(db, log, { resumed: true });
      return { state: "converted", resumed: true, sessions: done.sessions, rounds: done.rounds };
    }
    forgetArtifactTrustEraCache();
    converting = true;
    const res = recordCleanEntries({
      versions: (versions || []).map((v) => ({
        artifactId: v.artifact_id,
        n: v.n,
        contentHash: v.content_hash,
        filesDigest: filesDigest(v.files_json),
        sourceDigest: sourceDigest(v.source_json),
        clearedBy: v.trust_cleared_at ? "approve" : "save",
      })),
      titles: (titles || []).map((a) => ({ artifactId: a.id, title: a.title })),
    });
    if (res.error) {
      log.error?.(`[artifact-trust] the boot could not write the record (${res.error}); clean versions read tainted until it can.`);
      // The marker stays "converting": a boot that may have recorded something is never converted
      // again. The operator sees the tainted reads; a later boot finishes the copies.
      forgetArtifactTrustEraCache();
      return { state: "converting", reason: res.error };
    }
    const done = await finishConversion(db, log, { resumed: false });
    log.log?.(`[artifact-trust] converted: ${(versions || []).length} owner-made/approved version(s) and ${(titles || []).length} owner-created title(s) recorded as clean (${res.skipped} unusable row(s))`);
    return { state: "converted", versions: (versions || []).length, titles: (titles || []).length, recorded: res.written, sessions: done.sessions, rounds: done.rounds };
  } catch (err) {
    const reason = String(err?.code || err?.message || err);
    log.error?.(`[artifact-trust] the boot could not complete (${reason}); clean versions read tainted.`);
    // "failed" only when no entry write was attempted: a retry of such a boot is safe and converts.
    // Past "converting" the marker stays, so nothing is ever converted twice.
    if (!converting) { try { writeEra("failed", reason); } catch { /* logged above */ } }
    forgetArtifactTrustEraCache();
    return { state: converting ? "converting" : "failed", reason };
  }
}