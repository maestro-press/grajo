/**
 * The artifact trust rule, in one place (Task 4.5, engineering question 4; host record, lane B hole 1).
 * The Artifacts bundle's store.js re-exports these, so the bundle and core (Make's previews) answer
 * the same way.
 *
 * TWO HALVES, AND THE SECOND ONE IS THE POINT. The DB columns may make a version or a title TAINTED
 * (`untrusted_input` / `title_tainted` are clean only as an explicit 0, and any value that is not one
 * of those is tainted — fail closed, no NULL-as-clean). They may never make it CLEAN: crow.db is bound
 * read-write into every contained bot, so `UPDATE artifact_versions SET untrusted_input=0`, a forged
 * `trust_cleared_at`, an inserted clean `current` version or an edited `content_hash` all used to be
 * believed by every reader. Clean therefore requires a POSITIVE host record
 * (`servers/shared/artifact-trust-record.js`, `<CROW_HOME>/secrets/artifact-trust.json`, MAC'd, never
 * in crow.db) that names this exact (artifact, version), content hash, file-manifest digest AND stored
 * source digest — or, for a title, this exact title's sha256. Every reader in the bundle and in core
 * decides through `isTainted` / `isTitleTainted`; `tests/artifact-trust-readers.test.js` inventories
 * the column readers so a new one cannot bypass them.
 *
 * THE RECORD IS REACHED THROUGH AN IMPORT-FREE SEAM (`artifact-trust-seam.js`), because this module is
 * loaded by bundle code (bot-reachable) and the record holds the key. With nothing installed — any
 * process but the gateway — nothing can be proven, so everything reads tainted.
 *
 * THE ERA. A home that has never been booted by a release that has the record has no
 * `<secrets>/artifact-trust-era.json` yet. The gateway's pre-listen converter
 * (`servers/gateway/boot/artifact-trust-era.js`) records the OWNER-MADE or OWNER-APPROVED versions and
 * the OWNER-CREATED titles, once (a bot-made row that merely reads clean is not evidence and stays
 * tainted until the owner approves it), copies the existing session taint rows into the ledger, and
 * writes the marker before it
 * listens. ONLY an explicit "pre-era" marker hands the decision to the DB columns — that is the
 * test suite's scratch home, marked exactly as it is for the bot definition, job and schedule eras.
 * Everything else fails closed (the record decides, and a missing proof is tainted): "converted",
 * "converting", "failed", "skipped", an unreadable marker, and an ABSENT one. Absent is not "never
 * booted" any more: a home this release has served from always has a marker, so an absent one means
 * the marker was deleted — a bot that could delete it could otherwise hand every reader back to the
 * columns.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveCrowHome } from "./crow-home.js";
import { isRoundTaintedOnHost, isSessionTaintedOnHost, isTitleClean, isVersionClean } from "./artifact-trust-seam.js";

/** The boot converter's marker: once written, only the host record can make a version clean. */
export const ARTIFACT_TRUST_ERA_FILENAME = "artifact-trust-era.json";
/** Every state the marker may hold. Only "pre-era" lets the DB columns decide (see
 *  `hostRecordDecides`); every other state — and an absent or unreadable marker — makes the host
 *  record the only proof. "converting" is the boot converter's in-progress mark: it is written BEFORE
 *  the first version/title entry, so a boot that dies after that point never re-converts (a retry only
 *  finishes the session/round copies and writes "converted"). */
export const ARTIFACT_TRUST_ERA_STATES = Object.freeze(["converted", "failed", "skipped", "pre-era", "converting"]);
const ERA_MAX_BYTES = 4096;

/** A trust flag is CLEAN only when it is an explicit 0 (number, bigint or the string "0");
 *  NULL, missing, corrupt or any other value, including " ", false and "0.0", reads as
 *  untrusted (fail closed; security review: no NULL-as-clean). */
export function flagUntrusted(x) { return !(x === 0 || x === 0n || x === "0"); }

/**
 * The digest of a version's file manifest (`artifact_versions.files_json`), which the record binds
 * beside the content hash. The content hash alone covers paths/keys/content types, so a writer that
 * rewrites `files_json` and recomputes the hash is refused by the record's stored hash — but a bot
 * could rewrite `files_json` and leave `content_hash` alone, and the origin serves whatever keys the
 * manifest names. Binding the manifest's own digest closes that. null for a row with no manifest
 * (which then cannot be proven clean).
 */
export function filesDigest(filesJson) {
  if (typeof filesJson !== "string" || filesJson === "") return null;
  return createHash("sha256").update(filesJson, "utf8").digest("hex");
}

/**
 * The digest of a version's stored SOURCE (`artifact_versions.source_json`), which the record binds
 * beside the content hash and the manifest. History's restore REPLAYS that source through the store
 * into a new, clean version, so without this a bot could rewrite the source of a recorded-clean
 * version and turn the owner's own restore into a clean version of the bot's text. sha256 of the
 * stored text, or of "" when the column is NULL (the brief's rule).
 *
 * `undefined` (a row read without its source column) answers `null`: nothing is proven about the
 * source, and `isTainted` then reads that row tainted rather than assuming an empty source.
 */
export function sourceDigest(sourceJson) {
  if (sourceJson === undefined) return null;
  if (sourceJson === null) return createHash("sha256").update("", "utf8").digest("hex");
  if (typeof sourceJson !== "string") return null;
  return createHash("sha256").update(sourceJson, "utf8").digest("hex");
}

// ─── the era record ────────────────────────────────────────────────────────

/** `<CROW_HOME>/secrets/artifact-trust-era.json`. */
export function artifactTrustEraPath() {
  return join(resolveCrowHome(), "secrets", ARTIFACT_TRUST_ERA_FILENAME);
}

/** The record itself (`artifact-trust-record.js` owns it; this copy of the name is what the reader that
 *  cannot import it — `servers/shared/report-anchor.js`, on the bundle's load path — names in its one
 *  operator line). It is a NAME, not a proof: nothing here reads or writes the file. */
export const ARTIFACT_TRUST_RECORD_FILENAME = "artifact-trust.json";

/** `<CROW_HOME>/secrets/artifact-trust.json` — the path an operator line points at. */
export function artifactTrustRecordPath() {
  return join(resolveCrowHome(), "secrets", ARTIFACT_TRUST_RECORD_FILENAME);
}

/** path → {mtimeMs, size, state}: the marker changes once (the converter's write), so a stat per
 *  predicate call is the whole cost of asking. */
const eraCache = new Map();

/** Test seam: forget the cached era reads (a test that swaps CROW_HOME or rewrites the marker). */
export function forgetArtifactTrustEraCache() { eraCache.clear(); }

/**
 * The era marker's state, read hardened (O_NOFOLLOW, this user's, no group/other bits, small) and
 * judged from the open fd: `"absent"`, `"unreadable"`, or one of ARTIFACT_TRUST_ERA_STATES. Never
 * throws. See `hostRecordDecides()` for what each state means: ONLY an explicit "pre-era" lets the DB
 * columns decide; absent and an unreadable marker both fail closed (the record decides).
 *
 * `opts.eraStatePath` names the marker file instead of `<CROW_HOME>/secrets/…`: the record module asks
 * about the marker sitting beside the record IT was pointed at (its `crowHome` / `trustPath` seams), so
 * a write's era question is about that home (cross-review L1).
 */
export function readArtifactTrustEraState(opts = {}) {
  let path;
  try { path = opts.eraStatePath || artifactTrustEraPath(); } catch { return { state: "unreadable" }; }
  let stat = null;
  try { stat = statSync(path); } catch (err) {
    return { state: err?.code === "ENOENT" ? "absent" : "unreadable" };
  }
  const cached = eraCache.get(path);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return { state: cached.state };
  let fd = null;
  let state = "unreadable";
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (st.isFile() && st.size <= ERA_MAX_BYTES && (st.mode & 0o077) === 0 && (uid === null || st.uid === uid)) {
      const buf = Buffer.alloc(st.size);
      let got = 0;
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got);
        if (n <= 0) break;
        got += n;
      }
      const doc = JSON.parse(buf.subarray(0, got).toString("utf8"));
      if (doc && typeof doc === "object" && !Array.isArray(doc) && ARTIFACT_TRUST_ERA_STATES.includes(doc.state)) {
        state = doc.state;
      }
    }
  } catch {
    state = "unreadable";
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
  eraCache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, state });
  return { state };
}

/**
 * Does the HOST RECORD decide trust in this home?
 *
 *   - "pre-era"  → NO. The DB columns still decide. Only the suite writes this (its scratch home is
 *                  marked exactly as it is for the bot definition, job and schedule eras), and the
 *                  converter never does.
 *   - ABSENT     → YES (rev 3). A home this release has served from always has a marker, so an
 *                  absent one means it was deleted — and a deleted marker must never hand every
 *                  reader back to the columns a contained bot can write. This is also the
 *                  trust-on-first-use direction: before the converter runs nothing is recorded, so
 *                  the rows read tainted and the converter is what records them.
 *   - everything else (converted, failed, skipped, unreadable) → YES: the record decides, and a
 *                  missing proof is tainted.
 */
export function hostRecordDecides() {
  return readArtifactTrustEraState().state !== "pre-era";
}

/** May these DB columns call a version clean with no host record? Only in a pre-era home. */
function dbColumnsDecide() {
  return !hostRecordDecides();
}

/**
 * Does the SESSION ledger decide taint for this (bot, thread) pair? Post-era it is ORed with the DB
 * rows: a pair is tainted when the ledger lists it (or cannot be read) OR when the rows say so. A
 * pre-era home has no ledger yet — the rows are the only record there is (the trust-on-first-use
 * window), so the ledger answer is false and the caller's DB read stands alone.
 */
export function sessionTaintedOnHost(botId, threadId) {
  if (!hostRecordDecides()) return false;
  return isSessionTaintedOnHost(botId, threadId);
}

/**
 * Does the host ledger list this (bot, thread) pair as an UNTRUSTED ROUND? This is the D23 LOCK
 * question, and it is deliberately narrower than `sessionTaintedOnHost`: a chat that only read
 * outside text (a session entry) still receives trusted rounds; its own writes read tainted. A
 * pre-era home has no ledger, so the round ROWS remain the only lock record there. Never throws.
 */
export function roundTaintedOnHost(botId, threadId) {
  if (!hostRecordDecides()) return false;
  return isRoundTaintedOnHost(botId, threadId);
}

// ─── the rule every reader asks ────────────────────────────────────────────

/**
 * Tainted = the DB columns say untrusted (or a NULL/anything-but-0 flag) and the owner has not cleared
 * it — OR the columns claim clean and the host record does not prove this exact version (artifact id,
 * n, content hash, file manifest AND stored source). A version row handed here must carry
 * `artifact_id`, `n`, `content_hash`, `files_json` and `source_json`; a row that does not cannot be
 * proven and reads tainted. A missing version is tainted.
 */
export function isTainted(v) {
  if (!v) return true;
  if (flagUntrusted(v.untrusted_input) && !v.trust_cleared_at) return true;
  if (dbColumnsDecide()) return false;
  return !isVersionClean(v.artifact_id, v.n, v.content_hash, filesDigest(v.files_json), sourceDigest(v.source_json));
}

/**
 * Tainted = `title_tainted` is not an explicit 0 — OR it is, and the host record does not prove this
 * exact title for this artifact. Needs `{id, title, title_tainted}`; anything else reads tainted.
 */
export function isTitleTainted(art) {
  if (!art || typeof art !== "object") return true;
  if (flagUntrusted(art.title_tainted)) return true;
  if (dbColumnsDecide()) return false;
  return !isTitleClean(art.id, art.title);
}