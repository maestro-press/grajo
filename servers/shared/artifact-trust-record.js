/**
 * The artifact trust RECORD — the POSITIVE host proof that a version or a title is clean.
 *
 * THE HOLE THIS CLOSES. A version's own DB columns decided trust: `artifact_versions.untrusted_input`
 * and `trust_cleared_at`, and `artifacts.title_tainted`. crow.db is bound read-write into every
 * contained bot, so a bot with bash could zero the flag, forge the exact `trust_cleared_at` write the
 * owner's Approve makes, INSERT its own clean `current` version, or edit a clean version's files. Every
 * reader believed the columns.
 *
 * THE RULE. Clean must be PROVEN, outside crow.db: `<CROW_HOME>/secrets/artifact-trust.json` (the 0700
 * secrets dir is never bound into a bot) holds one MAC'd entry per clean version
 * `{kind: "version", artifact_id, n, content_hash, files_sha256, source_sha256, cleared_by: "save"|"approve", at, mac}`
 * and one per clean title `{kind: "title", artifact_id, title_sha256, at, mac}`. A read is clean only
 * when a VERIFIED entry matches the live row's identity — and for a version that identity is its
 * `content_hash`, the digest of its exact file manifest (`files_json`) AND the digest of its stored
 * SOURCE (`source_json`), so editing a clean version's files, repointing its manifest or its hash, or
 * rewriting the source a History restore would replay reads tainted. Missing file, unreadable, unsafe,
 * over the size cap, corrupt, a foreign key, a bad MAC, or an entry written before `source_sha256`
 * existed (no such entry exists on a real install): all TAINTED (`isVersionClean`/`isTitleClean` answer
 * false — the read rule lives in `servers/shared/artifact-trust.js`).
 *
 * THE SESSION LEDGER (review rev 3) IS THE SAME FILE. The positive record only stops forgeries made
 * AFTER a save; the gateway's save-time judgement still READ deletable rows (`artifact_session_taint`,
 * `artifact_rounds.untrusted_input`), so a bot that deleted its taint rows and zeroed its rounds got
 * its next save RECORDED as clean. Entries of kind `session {kind, bot_id, thread_id, at, mac}` and
 * `round {kind, bot_id, thread_id, at, mac}` are append-only: the writers never clear one and the
 * prune NEVER removes one. `session` is the D22 record (the chat read outside text): it taints what
 * the chat writes. `round` is an untrusted round: it taints AND locks the chat for trusted rounds
 * (the D23 split — a chat that only read outside text still receives trusted rounds). A pair reads
 * tainted when either kind lists it — whatever its MAC says (a listed pair is tainted; a forged entry
 * can only add taint) — and (post-era) when the file is missing, unreadable or unsafe, so deleting the
 * ledger can only make a session read tainted, never clean. `kind` is part of EVERY entry's MAC input,
 * so one kind can never be replayed as another.
 *
 * WRITERS ARE HOST-SIDE ONLY. This module holds the token-mac key, so it must never be reachable from
 * bot code: only the gateway's pre-listen boot (`servers/gateway/boot/artifact-trust-era.js`) imports
 * it, which INSTALLS it into the import-free seam (`servers/shared/artifact-trust-seam.js`) that the
 * bundle's store writes and reads through. A process that never installed it writes nothing and proves
 * nothing, so every version it reads is tainted.
 *
 * THE FILE IS THE LEDGER ENGINE'S (servers/shared/host-ledger.js): a hardened reader (O_NOFOLLOW, this
 * user's, no group/other bits, size-capped), a cross-process `O_EXCL` lock, and an atomic
 * temp+fsync+rename write. A MISSING file may be created only BEFORE the era converts (`mayCreateRecord`,
 * cross-review L1): before it, "no proof yet" can only make versions TAINTED (never clean); after it the
 * file is the whole record — proofs AND the append-only session/round taint ledger — so a missing one is
 * restored from a backup, never started over. That is the same missing-file rule the other sealed host
 * ledgers keep.
 *
 * THE REPORT ANCHOR IS THE SAME FILE, A SECOND ENTRY KIND (kind `report`). A report draws its document
 * as an artifact version (`servers/gateway/reports/artifact-bridge.js`), and "this artifact is a
 * report's, and version n of it came from a run" used to be answerable ONLY from rows in bot-writable
 * crow.db (`report_versions`, `reports.artifact_id`): a bot that deleted the rows, nulled the claim, or
 * dropped and recreated the reports tables made a report artifact look ordinary, which is the whole
 * publish / bot-read / publication gate (#366 + #37). The anchor is the POSITIVE host proof, outside
 * crow.db, that the artifact is a report's whatever the rows say:
 *
 *   report_artifacts[<artifact id>] = {kind: "report", artifact_id, report_ids: [...],
 *                                      ranges: [[from, to], …], at, mac}
 *
 * The versions are stored as a COMPACT RANGE LIST (`ranges`, consecutive n merged), so a busy recurring
 * report — hundreds of versions — costs one range instead of hundreds of entries and can never grow the
 * record past its shared size cap (over the cap NOTHING is proven, which fails the anchor closed).
 * `reportAnchorOf` answers `{listed, reportIds, versions(n)}` or `{fault}`: a listed artifact is a
 * report's, and a `fault` (missing/unreadable/unsafe/corrupt entry, a bad MAC, a kind that is not
 * `report`) proves nothing at all — post-era `servers/shared/report-anchor.js` therefore reads EVERY
 * artifact as damaged while the record cannot be used (deleting crow.db's evidence is the attack, so the
 * refusing answer cannot be limited to the artifacts it still names). The anchor is written BEFORE the
 * version batch (an anchor never hurts: once a report's, always a report's) and the version n is
 * recorded AFTER the batch commits (a row with no record is merely stricter; a
 * recorded n whose row is gone is damage). An anchor is NEVER pruned (`ARTIFACT_TRUST_PRUNABLE_KINDS`
 * is `version`/`title`): it outlives its rows by design, because that is exactly the case it defends.
 * The rows are copied into it ONCE, by the era converter's `finishConversion` (trust on first use) —
 * never on a later boot of a converted home, so a bot's fake `report_versions` rows are never anchored.
 *
 * THE ERA (`<CROW_HOME>/secrets/artifact-trust-era.json`) is the boot converter's marker: until it is
 * written, a home predates the record and the DB columns still decide (that is the trust-on-first-use
 * window the design states; the suite marks its scratch home "pre-era" exactly as it does for the bot
 * definition, job and schedule eras). The converter writes it on the first boot, so every home a
 * gateway has SERVED from is "converted", and absent/unreadable states fail closed. Only an explicit
 * "pre-era" marker hands a decision back to bot-writable crow.db — for the report anchor too, where
 * that is the ONE home state in which `reportsHalfPresent`-style DB heuristics still decide
 * (`servers/shared/report-anchor.js`). See `artifact-trust.js`'s `hostRecordDecides()`.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { macToken, tokenMacKeyPath, verifyMacValue } from "./token-mac.js";
// The key a signer needs: the existing one, or (only on a box with no key, no state file and no era
// at all) a new one. A lost or invalid key is never replaced here — the write fails and the version
// reads tainted, exactly like every other sealed host record.
import { ensureSigningKeyFor } from "./bot-def-mac.js";
import { HOST_LEDGER_MAX_BYTES, readLedgerFile, updateLedger } from "./host-ledger.js";
import { installArtifactTrust } from "./artifact-trust-seam.js";
import { ARTIFACT_TRUST_RECORD_FILENAME, readArtifactTrustEraState } from "./artifact-trust.js";

/** The family domain of an artifact trust MAC. A separate family keeps it from ever being replayed as
 *  a credential verifier (or vice versa). */
export const ARTIFACT_TRUST_FAMILY = "artifact:trust";
/** The record's file name inside the 0700 secrets dir (never bound into a bot). */
export const ARTIFACT_TRUST_FILENAME = ARTIFACT_TRUST_RECORD_FILENAME;
/** The boot converter's era marker (see the header). */
export const ARTIFACT_TRUST_ERA_FILENAME = "artifact-trust-era.json";
/** Who proved a version clean. */
export const ARTIFACT_TRUST_CLEARED_BY = Object.freeze(["save", "approve"]);
/**
 * The entry KINDS this record knows. `kind` is bound into every entry's MAC input, so an entry can
 * never be replayed as another kind (a version entry lifted into the session map, or vice versa).
 */
export const ARTIFACT_TRUST_KINDS = Object.freeze(["version", "title", "session", "round", "report"]);
/**
 * The only kinds `pruneArtifactTrustRecord` may ever remove. `session` and `round` are append-only
 * (rev 3), and a kind this release does not know (an entry a later release wrote, e.g. lane A's
 * report anchors) is never touched: an allow-list, not a deny-list, so a new kind is never pruned by
 * accident.
 */
export const ARTIFACT_TRUST_PRUNABLE_KINDS = Object.freeze(["version", "title"]);
/** The record's size cap: past it, NOTHING is proven (an over-cap file reads as unsafe). */
export const ARTIFACT_TRUST_MAX_BYTES = HOST_LEDGER_MAX_BYTES;
const RECORD_VERSION = 1;
const AT_MAX = 40;
const HASH_MAX = 128;
const ID_MAX = 200;
const TITLE_MAX = 4000;
/** The most report ids one anchor may name (a report artifact belongs to one report today; the list is
 *  a list so a future merge of two reports does not need a new shape). */
export const REPORT_IDS_MAX = 200;
/** The most ranges one anchor may hold. A range is `[from, to]` and consecutive versions MERGE, so a
 *  report with 20,000 versions in 20,000 distinct runs still fits; past this the write is refused rather
 *  than letting one artifact grow the shared record toward its fail-closed cap. */
export const REPORT_RANGES_MAX = 20000;
/** Versions are bounded by the same number the sync ledgers use for ids (a safe whole number). */
const RANGE_MAX = 2 ** 40;

// ─── paths ─────────────────────────────────────────────────────────────────

/** The key location this record sits beside (`<secrets>/token-hmac.key` → its directory). */
function keyLocation(opts = {}) {
  const out = {};
  for (const key of ["crowHome", "path", "statePath"]) {
    if (opts[key] !== undefined) out[key] = opts[key];
  }
  return out;
}

/** `<secrets>/artifact-trust.json`. `opts.trustPath` names the file; `opts.crowHome` the home. */
export function artifactTrustPath(opts = {}) {
  return opts.trustPath || join(dirname(tokenMacKeyPath(keyLocation(opts))), ARTIFACT_TRUST_FILENAME);
}

// ─── the entry shapes ──────────────────────────────────────────────────────

const isArtifactId = (v) => typeof v === "string" && v.length > 0 && v.length <= ID_MAX && !/[\u0000-\u001f\u007f]/.test(v);
const isHash = (v) => typeof v === "string" && v.length > 0 && v.length <= HASH_MAX && /^[0-9a-f]+$/.test(v);
const isAt = (v) => typeof v === "string" && v.length <= AT_MAX && Number.isFinite(Date.parse(v));
const isMac = (v) => typeof v === "string" && v.length > 0 && v.length <= 256;

/** The version key in the record (`<artifact id>#<n>`). */
export const versionRecordKey = (artifactId, n) => `${artifactId}#${Number(n)}`;
/** The session key in the record (`<bot id>\u0000<thread id>`: neither id can hold a NUL). */
export const sessionRecordKey = (botId, threadId) => `${botId}\u0000${threadId}`;

/** The report anchor's key in the record: the artifact id itself. */
export const reportRecordKey = (artifactId) => artifactId;

/** The MAC input of one version entry (a fixed-order array: canonical, no key order to drift). */export function versionCanonical(entry) {
  return JSON.stringify([
    "artifact-trust:v1", "version", entry.artifact_id, Number(entry.n), entry.content_hash, entry.files_sha256, entry.source_sha256, entry.cleared_by, entry.at,
  ]);
}

/** The MAC input of one title entry. */
export function titleCanonical(entry) {
  return JSON.stringify(["artifact-trust:v1", "title", entry.artifact_id, entry.title_sha256, entry.at]);
}

/** The MAC input of one session entry (rev 3: the append-only taint ledger of (bot, thread) pairs). */
export function sessionCanonical(entry) {
  return JSON.stringify(["artifact-trust:v1", "session", entry.bot_id, entry.thread_id, entry.at]);
}

/**
 * The MAC input of one ROUND entry (rev 3b). An untrusted ROUND is its own kind: it is what LOCKS a
 * chat (`isLocked`), while a session entry (D22: it read outside text) only taints what it writes.
 * The literal is in the MAC input, so a round entry can never be replayed as a session entry.
 */
export function roundCanonical(entry) {
  return JSON.stringify(["artifact-trust:v1", "round", entry.bot_id, entry.thread_id, entry.at]);
}

/**
 * The MAC input of one report ANCHOR entry. `ranges` is the compact version list, so the proof covers
 * exactly which versions were anchored (a bot-writable mapping row can never add one).
 */
export function reportCanonical(entry) {
  return JSON.stringify([
    "artifact-trust:v1", "report", entry.artifact_id, entry.report_ids, entry.ranges, entry.at,
  ]);
}

/** One readable version entry, or null (a shape the record never writes is dropped, never trusted). */
function cleanVersionEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.kind !== "version") return null;
  const n = Number(e.n);
  if (!isArtifactId(e.artifact_id)) return null;
  if (!Number.isSafeInteger(n) || n < 1) return null;
  if (!isHash(e.content_hash)) return null;
  if (!isHash(e.files_sha256) || e.files_sha256.length !== 64) return null;
  // An entry written before the source was bound proves nothing about a version any more: a reader
  // cannot tell a clean source from one a bot rewrote, so it is DROPPED (tainted), never upgraded.
  if (!isHash(e.source_sha256) || e.source_sha256.length !== 64) return null;
  if (!ARTIFACT_TRUST_CLEARED_BY.includes(e.cleared_by)) return null;
  if (!isAt(e.at) || !isMac(e.mac)) return null;
  return {
    kind: "version", artifact_id: e.artifact_id, n, content_hash: String(e.content_hash).toLowerCase(),
    files_sha256: String(e.files_sha256).toLowerCase(), source_sha256: String(e.source_sha256).toLowerCase(),
    cleared_by: e.cleared_by, at: e.at, mac: e.mac,
  };
}

/** One readable title entry, or null. */
function cleanTitleEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.kind !== "title") return null;
  if (!isArtifactId(e.artifact_id)) return null;
  if (!isHash(e.title_sha256)) return null;
  if (!isAt(e.at) || !isMac(e.mac)) return null;
  return { kind: "title", artifact_id: e.artifact_id, title_sha256: String(e.title_sha256).toLowerCase(), at: e.at, mac: e.mac };
}

/** One readable (bot, thread) pair entry — kind "session" or "round" — or null. */
function cleanPairEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.kind !== "session" && e.kind !== "round") return null;
  if (!isArtifactId(e.bot_id)) return null;
  if (!isArtifactId(e.thread_id)) return null;
  if (!isAt(e.at) || !isMac(e.mac)) return null;
  return { kind: e.kind, bot_id: e.bot_id, thread_id: e.thread_id, at: e.at, mac: e.mac };
}

/**
 * One readable REPORT ANCHOR entry, or null when it is not exactly the shape this module writes. A
 * malformed entry never reads as "not listed" on its own — `parseRecord` keeps the artifact id in
 * `reportFaults` so the anchor answers `{fault}`, which is the refusing answer (see `reportAnchorOf`).
 */
function cleanReportEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (e.kind !== "report") return null;
  if (!isArtifactId(e.artifact_id)) return null;
  if (!Array.isArray(e.report_ids) || !e.report_ids.length || e.report_ids.length > REPORT_IDS_MAX) return null;
  const reportIds = [];
  for (const id of e.report_ids) {
    if (!isArtifactId(id)) return null;
    reportIds.push(id);
  }
  const ranges = cleanRanges(e.ranges);
  if (!ranges) return null;
  if (!isAt(e.at) || !isMac(e.mac)) return null;
  return { kind: "report", artifact_id: e.artifact_id, report_ids: reportIds, ranges, at: e.at, mac: e.mac };
}

/**
 * A stored range list, canonicalized/validated: pairs of safe whole numbers, `1 <= from <= to`, sorted,
 * non-overlapping and NEVER adjacent (a consecutive n always merges), and bounded by `REPORT_RANGES_MAX`.
 * An EMPTY list is legitimate (the artifact was anchored before its first version batch committed, or
 * that batch failed). Anything else is null: the record only ever writes the canonical form, so a list
 * that is not is not a list this release wrote.
 */
function cleanRanges(list) {
  if (!Array.isArray(list) || list.length > REPORT_RANGES_MAX) return null;
  const out = [];
  for (const range of list) {
    if (!Array.isArray(range) || range.length !== 2) return null;
    const from = Number(range[0]);
    const to = Number(range[1]);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
    if (from < 1 || to < from || to > RANGE_MAX) return null;
    out.push([from, to]);
  }
  for (let i = 1; i < out.length; i += 1) if (out[i][0] <= out[i - 1][1] + 1) return null;
  return out;
}

/** Is `n` inside these ranges? (The anchor's own `versions(n)` question.) */
function inRanges(ranges, n) {
  return ranges.some(([from, to]) => n >= from && n <= to);
}

/**
 * The ledger engine's `parse`: `{state}` for a usable file, `{corrupt: true}` for structural damage
 * (a wrong version, a non-object `versions`). Individual malformed entries are DROPPED instead of
 * failing the file: one bad entry taints that one version, and must never destroy the owner's other
 * proofs (nor make a writer refuse the whole file forever).
 */
/** Top-level members this module OWNS. Everything else in the file is carried through untouched. */
const OWN_KEYS = new Set(["v", "versions", "titles", "sessions", "report_artifacts", "updated_at"]);

function parseRecord(doc) {
  if (doc === null) return { state: { versions: {}, titles: {}, sessions: {}, reports: {}, reportFaults: new Set(), extra: {} } };
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { corrupt: true };
  if (doc.v !== RECORD_VERSION) return { corrupt: true };
  const versionsIn = doc.versions === undefined ? {} : doc.versions;
  const titlesIn = doc.titles === undefined ? {} : doc.titles;
  const sessionsIn = doc.sessions === undefined ? {} : doc.sessions;
  const reportsIn = doc.report_artifacts === undefined ? {} : doc.report_artifacts;
  if (!versionsIn || typeof versionsIn !== "object" || Array.isArray(versionsIn)) return { corrupt: true };
  if (!titlesIn || typeof titlesIn !== "object" || Array.isArray(titlesIn)) return { corrupt: true };
  if (!sessionsIn || typeof sessionsIn !== "object" || Array.isArray(sessionsIn)) return { corrupt: true };
  if (!reportsIn || typeof reportsIn !== "object" || Array.isArray(reportsIn)) return { corrupt: true };
  const versions = {};
  const titles = {};
  const sessions = {};
  const reports = {};
  // An artifact id whose anchor entry this release cannot read as a `report` entry (a wrong kind — a
  // REPLAYED `version` entry, say — a bad shape, a non-canonical range list). It must NOT read as "not
  // listed": that would let a damaged anchor hand a report artifact back to crow.db, so it is a FAULT
  // for that artifact (and only that artifact: one bad entry never sinks the others).
  const reportFaults = new Set();
  for (const [key, entry] of Object.entries(versionsIn)) {
    const c = cleanVersionEntry(entry);
    if (c && key === versionRecordKey(c.artifact_id, c.n)) versions[key] = c;
  }
  for (const [key, entry] of Object.entries(titlesIn)) {
    const c = cleanTitleEntry(entry);
    if (c && key === c.artifact_id) titles[key] = c;
  }
  for (const [key, entry] of Object.entries(sessionsIn)) {
    const c = cleanPairEntry(entry);
    if (c && key === sessionRecordKey(c.bot_id, c.thread_id)) sessions[key] = c;
  }
  for (const [key, entry] of Object.entries(reportsIn)) {
    const c = cleanReportEntry(entry);
    if (c && key === reportRecordKey(c.artifact_id)) reports[key] = c;
    else if (isArtifactId(key)) reportFaults.add(key);
  }
  // A kind this release does not know is PRESERVED verbatim and never read as a proof: the prune can
  // only ever remove the kinds on its allow-list, so a later release's entries survive an older
  // boot untouched.
  const extra = {};
  for (const [key, value] of Object.entries(doc)) if (!OWN_KEYS.has(key)) extra[key] = value;
  return { state: { versions, titles, sessions, reports, reportFaults, extra } };
}

/** The document to persist (`updated_at` is bookkeeping, never MAC'd). */
function recordDoc(state, at) {
  return {
    v: RECORD_VERSION,
    ...(state.extra || {}),
    versions: state.versions,
    titles: state.titles,
    sessions: state.sessions || {},
    // The report ANCHORS are never pruned and never rewritten by any other writer: an anchor outlives the
    // rows it defends, which is exactly the case it exists for.
    report_artifacts: state.reports || {},
    updated_at: at,
  };
}

// ─── reads ─────────────────────────────────────────────────────────────────

/**
 * Read the record HARDENED. `{versions, titles, sessions, reports, extra}` when it can be used;
 * `{unusable: reason}` otherwise (missing, unsafe, over the cap, corrupt, unreadable). Every caller treats
 * `unusable` as "nothing is proven": an unreadable record must never read as "no entries" (that is
 * the same answer) NOR as "trust the columns" (that would fail open), and for the session ledger it is
 * the TAINTED answer outright. `reports` is the report-anchor map and `reportFaults` the artifact ids
 * whose entry could not be read (a fault, never "not listed").
 */
export function readArtifactTrustRecord(opts = {}) {
  const path = artifactTrustPath(opts);
  let st;
  try {
    st = readLedgerFile(path, { label: "artifact trust record", maxBytes: ARTIFACT_TRUST_MAX_BYTES });
  } catch (err) {
    return { path, unusable: err?.code || "read" };
  }
  if (st.unsafe) return { path, unusable: "unsafe" };
  if (st.corrupt) return { path, unusable: "corrupt" };
  if (!st.exists) return { path, unusable: "missing" };
  const parsed = parseRecord(st.doc);
  if (parsed.corrupt) return { path, unusable: "corrupt" };
  return { path, ...parsed.state };
}

const sha256Hex = (v) => createHash("sha256").update(String(v), "utf8").digest("hex");

/**
 * Is this exact version proven clean? TRUE only when the record holds a VERIFIED entry for
 * (artifact id, n) whose `content_hash`, file-manifest digest and SOURCE digest are these. Never
 * throws; anything unknown, missing or mismatched answers false (the caller reads the version as
 * tainted).
 *
 * `sourceSha256` is the digest of the stored `source_json` text (`sourceDigest` in
 * `servers/shared/artifact-trust.js`: sha256 of the text, or of "" when the row's source is NULL).
 * The shared predicate always offers it. Two values are NOT a source: `null` (the row was read
 * without its source, or it holds something that is not text — nothing can be proven, so the answer
 * is TAINTED) and `undefined` (this 5th slot used to be `opts`, so a caller that skipped it is
 * answered on the row identity alone). Every reader in this process goes through `isTainted`, which
 * passes it.
 */
export function isVersionClean(artifactId, n, contentHash, filesDigest, sourceSha256, opts = {}) {
  // The 5th positional used to be `opts`; keep answering that form (its own callers must not silently
  // start reading `{}` as a digest).
  if (sourceSha256 !== null && typeof sourceSha256 === "object") { opts = sourceSha256; sourceSha256 = undefined; }
  try {
    if (!isArtifactId(artifactId)) return false;
    const nn = Number(n);
    if (!Number.isSafeInteger(nn) || nn < 1) return false;
    if (!isHash(contentHash)) return false;
    if (!isHash(filesDigest)) return false;
    const rec = readArtifactTrustRecord(opts);
    if (rec.unusable) return false;
    const entry = rec.versions[versionRecordKey(artifactId, nn)];
    if (!entry) return false;
    if (entry.artifact_id !== artifactId || entry.n !== nn) return false;
    if (entry.content_hash !== String(contentHash).toLowerCase()) return false;
    if (String(entry.files_sha256).toLowerCase() !== String(filesDigest).toLowerCase()) return false;
    if (sourceSha256 !== undefined) {
      // Offered: it must BE a digest and it must be this entry's. A row read without its source (`null`)
      // proves nothing about the source a History restore would replay, so it reads tainted.
      if (typeof sourceSha256 !== "string" || !isHash(sourceSha256) || sourceSha256.length !== 64) return false;
      if (String(entry.source_sha256).toLowerCase() !== sourceSha256.toLowerCase()) return false;
    }
    return verifyMacValue(ARTIFACT_TRUST_FAMILY, versionCanonical(entry), entry.mac, keyLocation(opts)).ok === true;
  } catch {
    return false;
  }
}

/**
 * The pair entry this record lists for (bot, thread), or null. A LISTED PAIR IS TAINTED whatever its
 * MAC: the ledger is append-only and only ever records taint, so a bad MAC is a tampered ledger, never
 * a clean pair. The readers below therefore do not verify the MAC to answer "is this tainted" — a
 * forged/edited entry can only ever ADD taint (the fail-closed direction).
 */
function listedPair(rec, botId, threadId) {
  const entry = rec.sessions[sessionRecordKey(botId, threadId)];
  if (!entry || entry.bot_id !== botId || entry.thread_id !== threadId) return null;
  return entry;
}

/**
 * Is this (bot, thread) pair on the host taint LEDGER? TRUE when a listing entry names it — either
 * kind (`session` or `round`), and whatever that entry's MAC says — and, so the ledger cannot be
 * laundered by deleting it, ALSO when the record file is missing, unreadable, unsafe, corrupt or over
 * the cap. A pair the record can read but does not list is not tainted by the ledger (the DB's own rows
 * still are; every caller ORs the two). Never throws.
 */
export function isSessionTaintedOnHost(botId, threadId, opts = {}) {
  try {
    // An identity the record could not have written (empty, oversized, control characters) can never
    // be proven absent, so it fails closed.
    if (!isArtifactId(botId) || !isArtifactId(threadId)) return true;
    const rec = readArtifactTrustRecord(opts);
    if (rec.unusable) return true;
    return listedPair(rec, botId, threadId) !== null;
  } catch {
    return true;
  }
}

/**
 * Is this (bot, thread) pair listed as an UNTRUSTED ROUND on the host ledger? This is the D23 lock
 * question: a session entry (D22: it read outside text) taints what the chat WRITES but must not stop
 * it receiving trusted rounds. Same fail-closed file rule as `isSessionTaintedOnHost`, and a listed
 * round entry counts whatever its MAC says. Never throws.
 */
export function isRoundTaintedOnHost(botId, threadId, opts = {}) {
  try {
    if (!isArtifactId(botId) || !isArtifactId(threadId)) return true;
    const rec = readArtifactTrustRecord(opts);
    if (rec.unusable) return true;
    const entry = listedPair(rec, botId, threadId);
    return !!entry && entry.kind === "round";
  } catch {
    return true;
  }
}

/**
 * IS THIS ARTIFACT A REPORT'S? The host ANCHOR's answer, and the only positive one there is (see the
 * header):
 *
 *   `{listed: true, reportIds, ranges, versions(n)}` — a VERIFIED entry names this artifact, so it is a
 *     report's whatever crow.db says, `ranges` is the compact version list as stored and `versions(n)`
 *     says whether that version was anchored to a run;
 *   `{listed: false}`                     — the record is readable and holds no anchor for it (this is
 *     NOT "ordinary" on its own: an artifact the DB calls a report's is then judged as damaged, see
 *     `servers/shared/report-anchor.js`, which is where the rule lives);
 *   `{fault: reason}`                     — the record cannot prove anything about it (missing,
 *     unreadable, unsafe, over the cap, corrupt, a bad MAC, an entry of another KIND replayed into the
 *     report map), and NOTHING is the refusing answer.
 *
 * A listed entry is answered whatever the DB rows say; the MAC is still required, because a report
 * anchor decides a REFUSAL and a forged or damaged one must fail closed rather than open. Never throws.
 */
export function reportAnchorOf(artifactId, opts = {}) {
  try {
    if (!isArtifactId(artifactId)) return { fault: "id" };
    const rec = readArtifactTrustRecord(opts);
    if (rec.unusable) return { fault: rec.unusable };
    const entry = rec.reports[reportRecordKey(artifactId)];
    if (!entry) {
      if (rec.reportFaults && rec.reportFaults.has(artifactId)) return { fault: "entry" };
      return { listed: false };
    }
    if (entry.artifact_id !== artifactId) return { fault: "entry" };
    if (verifyMacValue(ARTIFACT_TRUST_FAMILY, reportCanonical(entry), entry.mac, keyLocation(opts)).ok !== true) {
      return { fault: "mac" };
    }
    const ranges = entry.ranges.map(([from, to]) => [from, to]);
    return {
      listed: true,
      reportIds: [...entry.report_ids],
      // The compact version list as stored, so a caller can ask "which versions were anchored?" without
      // re-reading the file (`servers/shared/report-anchor.js` walks it to notice a deleted mapping row).
      ranges,
      at: entry.at,
      // The version question the readers ask: was THIS n anchored to a run of the report?
      versions: (n) => {
        const nn = Number(n);
        return Number.isSafeInteger(nn) && nn >= 1 && inRanges(ranges, nn);
      },
    };
  } catch {
    return { fault: "read" };
  }
}

/** Is this exact title proven clean? The rule of `isVersionClean`, over the title's sha256. */
export function isTitleClean(artifactId, title, opts = {}) {
  try {
    if (!isArtifactId(artifactId)) return false;
    if (typeof title !== "string" || title.length === 0 || title.length > TITLE_MAX) return false;
    const rec = readArtifactTrustRecord(opts);
    if (rec.unusable) return false;
    const entry = rec.titles[artifactId];
    if (!entry || entry.artifact_id !== artifactId) return false;
    if (entry.title_sha256 !== sha256Hex(title)) return false;
    return verifyMacValue(ARTIFACT_TRUST_FAMILY, titleCanonical(entry), entry.mac, keyLocation(opts)).ok === true;
  } catch {
    return false;
  }
}

// ─── writes ────────────────────────────────────────────────────────────────

/** One loud line per process per refusal reason: a write that fails leaves versions tainted, and the
 *  operator must be able to see why without a log flood per save. */
const warned = new Set();
function warnOnce(reason, detail) {
  if (warned.has(reason)) return;
  warned.add(reason);
  console.warn(`[artifact-trust] the clean-version record could not be written (${reason}): ${detail}. Versions saved now read tainted until it can.`);
}
/** Test seam: forget the once-per-process warnings. */
export function forgetArtifactTrustWarnings() { warned.clear(); }

/**
 * May a write CREATE a missing record? Only while this home's era has not converted (cross-review L1).
 *
 * Before the conversion a missing file is "no proof yet": creating it can only make versions tainted,
 * never clean, and the era boot itself needs it (a home with nothing recorded yet would otherwise have
 * no file at all). AFTER the conversion the file IS the record — every version/title proof AND the
 * whole append-only session/round taint ledger — so a missing one is a fault to restore from a backup.
 * Starting it over would silently forget every taint entry a bot's next save is judged by (Tier A),
 * so a write then refuses with the existing `ARTIFACT_TRUST_MISSING` line and everything reads tainted.
 * `bot-job-seal`, `sync-outbox-seal` and the bot-share ledger gate their own creation the same way.
 *
 * The marker is read BESIDE this write's own record path, so a seam-addressed home answers for itself.
 */
function mayCreateRecord(opts = {}) {
  try {
    const eraStatePath = join(dirname(artifactTrustPath(opts)), ARTIFACT_TRUST_ERA_FILENAME);
    return readArtifactTrustEraState({ eraStatePath }).state !== "converted";
  } catch {
    return false; // cannot tell which home this is → never create one
  }
}

function ledgerOptions(extra = {}) {
  return {
    label: "artifact trust record",
    parse: parseRecord,
    maxBytes: ARTIFACT_TRUST_MAX_BYTES,
    codes: {
      unreadable: "ARTIFACT_TRUST_UNREADABLE",
      corrupt: "ARTIFACT_TRUST_CORRUPT",
      missing: "ARTIFACT_TRUST_MISSING",
      locked: "ARTIFACT_TRUST_LOCKED",
    },
    // A missing record is created only BEFORE the era converts (see `mayCreateRecord`).
    allowCreate: mayCreateRecord(extra),
    lock: { attempts: lockAttempts },
    ...extra,
  };
}

/** How many `O_EXCL` attempts a write spends on the file lock (the engine's 5 ms apart). */
let lockAttempts = 400;
/**
 * Bound the synchronous lock wait in this process. The gateway sets 200 ms at boot: a record write
 * happens on an artifact SAVE (a request path), so a contended lock must fail (and leave that version
 * tainted) rather than stall the event loop for the engine's default ~2 s. The owner CLI and tests
 * keep the default.
 */
export function setArtifactTrustLockBudget(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) lockAttempts = Math.max(1, Math.min(400, Math.ceil(n / 5)));
  return lockAttempts;
}

/**
 * Record clean versions and titles in ONE locked write (the boot converter's first pass, so a big
 * history is not rewritten once per version). Entries are `{artifactId, n, contentHash, filesDigest,
 * sourceDigest, clearedBy}` and `{artifactId, title}`; malformed ones are skipped (`filesDigest` is
 * `filesDigest(files_json)` and `sourceDigest` is `sourceDigest(source_json)`, both from
 * `servers/shared/artifact-trust.js`: a version whose source cannot be bound is never recorded).
 * @returns {{written: number, skipped: number, error?: string}}
 */
export function recordCleanEntries({ versions = [], titles = [], at } = {}, opts = {}) {
  const stamp = isAt(at) ? at : new Date().toISOString();
  const versionEntries = [];
  for (const v of Array.isArray(versions) ? versions : []) {
    if (!isArtifactId(v?.artifactId)) continue;
    const n = Number(v?.n);
    if (!Number.isSafeInteger(n) || n < 1) continue;
    if (!isHash(v?.contentHash)) continue;
    if (!isHash(v?.filesDigest)) continue;
    // The source is part of the proof: a version whose source digest is unknown is not recorded.
    if (!isHash(v?.sourceDigest) || v.sourceDigest.length !== 64) continue;
    const clearedBy = ARTIFACT_TRUST_CLEARED_BY.includes(v?.clearedBy) ? v.clearedBy : "save";
    versionEntries.push({
      kind: "version", artifact_id: v.artifactId, n, content_hash: String(v.contentHash).toLowerCase(),
      files_sha256: String(v.filesDigest).toLowerCase(), source_sha256: String(v.sourceDigest).toLowerCase(),
      cleared_by: clearedBy, at: stamp,
    });
  }
  const titleEntries = [];
  for (const t of Array.isArray(titles) ? titles : []) {
    if (!isArtifactId(t?.artifactId)) continue;
    if (typeof t?.title !== "string" || t.title.length === 0 || t.title.length > TITLE_MAX) continue;
    titleEntries.push({ kind: "title", artifact_id: t.artifactId, title_sha256: sha256Hex(t.title), at: stamp });
  }
  const skipped = (Array.isArray(versions) ? versions.length : 0) + (Array.isArray(titles) ? titles.length : 0)
    - versionEntries.length - titleEntries.length;
  if (!versionEntries.length && !titleEntries.length) return { written: 0, skipped };
  const path = artifactTrustPath(opts);
  try {
    // Minting a MAC needs the key: create one only in token-mac's "first-boot" state (the gateway's
    // token-hmac boot has already done this on a real install; a test home gets its own).
    ensureSigningKeyFor(keyLocation(opts));
    return updateLedger(path, (state) => {
      let written = 0;
      for (const v of versionEntries) {
        const key = versionRecordKey(v.artifact_id, v.n);
        const prev = state.versions[key];
        if (prev && prev.content_hash === v.content_hash && prev.files_sha256 === v.files_sha256 && prev.source_sha256 === v.source_sha256 && prev.cleared_by === v.cleared_by) continue;
        state.versions[key] = { ...v, mac: macToken(ARTIFACT_TRUST_FAMILY, versionCanonical(v), keyLocation(opts)) };
        written += 1;
      }
      for (const t of titleEntries) {
        const prev = state.titles[t.artifact_id];
        if (prev && prev.title_sha256 === t.title_sha256) continue;
        state.titles[t.artifact_id] = { ...t, mac: macToken(ARTIFACT_TRUST_FAMILY, titleCanonical(t), keyLocation(opts)) };
        written += 1;
      }
      if (!written) return { write: false, value: { written: 0, skipped } };
      return { doc: recordDoc(state, stamp), value: { written, skipped } };
    }, ledgerOptions(opts));
  } catch (err) {
    warnOnce(err?.code || "write", err?.message || String(err));
    return { written: 0, skipped, error: err?.code || "write" };
  }
}

/**
 * Record one version as clean. `clearedBy` is `"save"` (the gateway judged its own save clean) or
 * `"approve"` (the owner approved a tainted version); `filesDigest` is `filesDigest(files_json)` and
 * `sourceSha256` is `sourceDigest(source_json)`, both from `servers/shared/artifact-trust.js`.
 * Called AFTER the version's insert (or the approve UPDATE) has committed: a version with no record
 * reads tainted, which is the safe direction.
 * @returns {boolean} true when the record now holds this proof. Never throws.
 */
export function recordCleanVersion(artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256, opts = {}) {
  if (!ARTIFACT_TRUST_CLEARED_BY.includes(clearedBy)) {
    warnOnce("cleared-by", `unknown cleared_by ${JSON.stringify(String(clearedBy))}`);
    return false;
  }
  const res = recordCleanEntries({ versions: [{ artifactId: artifactId, n, contentHash, clearedBy, filesDigest, sourceDigest: sourceSha256 }] }, opts);
  return !res.error;
}

/** Record one title as clean (its sha256 is what is stored). Never throws. */
export function recordCleanTitle(artifactId, title, opts = {}) {
  const res = recordCleanEntries({ titles: [{ artifactId: artifactId, title }] }, opts);
  return !res.error;
}

/**
 * Add `n` to a canonical range list, MERGING it with its neighbours (consecutive versions must never
 * accumulate one range per version: the record would grow without bound and its cap is a fail-closed
 * cliff). Returns the new list, or null when it would exceed `REPORT_RANGES_MAX`.
 */
function addRangeVersion(ranges, n) {
  const out = ranges.map(([from, to]) => [from, to]);
  out.push([n, n]);
  out.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, to] of out) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged.length > REPORT_RANGES_MAX ? null : merged;
}

/**
 * Record REPORT ANCHORS in ONE locked write (the boot converter's whole history, so a busy instance is
 * not rewritten once per version). `anchors` is `[{artifactId, reportId, n?}]`: an entry with no `n`
 * anchors the ARTIFACT only (it is a report's), one with `n` also anchors that version. Entries are
 * ADDITIVE — an existing anchor is extended, never replaced — because "once a report's, always a
 * report's": a deleted row must not be able to take the anchor back.
 *
 * THE LEDGER IS NEVER CREATED HERE (`allowCreate: false` unless the caller passes `true`, which only the
 * era converter's trust-on-first-use step does, before its marker says "converted" — cross-review L1).
 * Post-era the file IS the record, so a write to a missing one REFUSES (`ARTIFACT_TRUST_MISSING`) and the
 * anchor is not made; the gateway's report bridge turns that into a failed run (lane A MED B) rather than
 * a report artifact nobody anchored.
 *
 * KNOWN LIMIT (lane A LOW, accepted): a fake `report_versions` row can still EXTEND a real anchor — it
 * adds report ids or a version range — so a report artifact can be made unavailable (its evidence no
 * longer accounts for every anchored version, which the readers refuse on). It cannot go the other way:
 * nothing a bot writes can make an anchored artifact read ORDINARY. Availability only, and the direction
 * that fails closed.
 *
 * @returns {{written: number, skipped: number, error?: string}} Never throws.
 */
export function recordReportEntries({ anchors = [], at } = {}, opts = {}) {
  const stamp = isAt(at) ? at : new Date().toISOString();
  const wanted = new Map();
  let skipped = 0;
  const list = Array.isArray(anchors) ? anchors : [];
  for (const anchor of list) {
    const artifactId = anchor?.artifactId;
    const reportId = anchor?.reportId;
    if (!isArtifactId(artifactId) || !isArtifactId(reportId)) { skipped += 1; continue; }
    const want = wanted.get(artifactId) || { reportIds: new Set(), ns: [] };
    want.reportIds.add(reportId);
    if (anchor.n !== undefined && anchor.n !== null) {
      const n = Number(anchor.n);
      if (!Number.isSafeInteger(n) || n < 1 || n > RANGE_MAX) { skipped += 1; continue; }
      want.ns.push(n);
    }
    wanted.set(artifactId, want);
  }
  if (!wanted.size) return { written: 0, skipped };
  const path = artifactTrustPath(opts);
  try {
    ensureSigningKeyFor(keyLocation(opts));
    return updateLedger(path, (state) => {
      if (!state.reports) state.reports = {};
      let written = 0;
      for (const [artifactId, want] of wanted) {
        const prev = state.reports[artifactId];
        const reportIds = new Set(prev ? prev.report_ids : []);
        for (const id of want.reportIds) reportIds.add(id);
        if (reportIds.size > REPORT_IDS_MAX) { skipped += 1; continue; }
        let ranges = prev ? prev.ranges.map(([from, to]) => [from, to]) : [];
        let tooMany = false;
        for (const n of want.ns) {
          const next = addRangeVersion(ranges, n);
          if (!next) { tooMany = true; break; }
          ranges = next;
        }
        if (tooMany) { skipped += 1; continue; }
        const sortedIds = [...reportIds].sort();
        if (prev
          && JSON.stringify(prev.report_ids) === JSON.stringify(sortedIds)
          && JSON.stringify(prev.ranges) === JSON.stringify(ranges)) continue;
        const entry = { kind: "report", artifact_id: artifactId, report_ids: sortedIds, ranges, at: stamp };
        state.reports[artifactId] = { ...entry, mac: macToken(ARTIFACT_TRUST_FAMILY, reportCanonical(entry), keyLocation(opts)) };
        written += 1;
      }
      if (!written) return { write: false, value: { written: 0, skipped } };
      return { doc: recordDoc(state, stamp), value: { written, skipped } };
    }, ledgerOptions({ ...opts, allowCreate: opts.allowCreate === true && mayCreateRecord(opts) }));
  } catch (err) {
    warnOnce(`report-${err?.code || "write"}`, err?.message || String(err));
    return { written: 0, skipped, error: err?.code || "write" };
  }
}

/**
 * Anchor one ARTIFACT as a report's (its report id, no version yet). The bridge calls this BEFORE the
 * version batch: an anchor never hurts (once a report's, always a report's), while a version row with no
 * anchor is a row a bot could delete unnoticed. Never throws.
 * @returns {boolean} true when the anchor is in the record now
 */
export function recordReportArtifact(artifactId, reportId, opts = {}) {
  const res = recordReportEntries({ anchors: [{ artifactId, reportId }] }, opts);
  // A no-op write (the anchor already names this report) is a success: the record holds it now.
  return !res.error;
}

/**
 * Anchor one VERSION of a report artifact. Called AFTER the version's batch committed: a crash between
 * leaves a row with no record (harmless — the row is stricter, and the row-driven judgement still runs),
 * while a recorded `n` whose row is gone is exactly the damage the readers refuse on. Never throws.
 * @returns {boolean} true when the anchor is in the record now
 */
export function recordReportVersion(artifactId, reportId, n, opts = {}) {
  const res = recordReportEntries({ anchors: [{ artifactId, reportId, n }] }, opts);
  return !res.error;
}

/**
 * Create the record file EMPTY when it does not exist (the era converter's first act, BEFORE the marker
 * says "converting"). A converted home must always hold a READABLE ledger: post-era a missing file means
 * "nothing can be proven", so without this a home with no artifacts yet — or with nothing recorded —
 * would read every session tainted AND could never save its way out of it (a clean save is only recorded
 * when the session is already clean). A corrupt or unsafe file is never replaced here: that one is the
 * operator's.
 *
 * Cross-review L1: this NEVER starts a converted home's ledger over (`mayCreateRecord`) — there it
 * answers false and the boot logs its one "which file to restore" line instead. It is also the ONE
 * place that may create the file after the anchors start being written: the conversion step calls it
 * BEFORE the marker says "converting", and no report-anchor write ever creates one (`allowCreate`).
 * @returns {boolean} true when the record is readable afterwards. Never throws.
 */
export function ensureArtifactTrustRecord(opts = {}) {
  try {
    const rec = readArtifactTrustRecord(opts);
    if (!rec.unusable) return true;
    if (rec.unusable !== "missing") return false;
    ensureSigningKeyFor(keyLocation(opts));
    updateLedger(artifactTrustPath(opts), (state) => ({
      doc: recordDoc(state, new Date().toISOString()), value: true,
    }), ledgerOptions(opts));
    return true;
  } catch (err) {
    warnOnce(`ensure-${err?.code || "write"}`, err?.message || String(err));
    return false;
  }
}

/**
 * The one writer behind both pair kinds. The ledger's map is keyed by (bot, thread), so a pair holds
 * ONE entry; that is enough because taint is never cleared. `round` STRENGTHENS a pair already listed
 * as `session` (an untrusted round must be able to lock a chat the D22 row only tainted), and a
 * `session` write for a pair already listed as `round` is a no-op. The prune never removes either.
 *
 * APPEND-ONLY IN THE ONLY DIRECTION THAT MATTERS: an existing entry is never cleared or weakened, and
 * the prune keeps every pair entry. A missing file is created only before the era converts
 * (`mayCreateRecord`; it can only make sessions read tainted, never clean) — after it, this write
 * refuses and the pair reads tainted, never clean. `pairs` is `[[botId, threadId], …]`, written in ONE
 * locked write (the boot converter's copy of a whole history).
 */
function recordPairTaints(kind, pairs = [], opts = {}) {
  const wanted = [];
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const botId = pair?.[0];
    const threadId = pair?.[1];
    if (!isArtifactId(botId) || !isArtifactId(threadId)) continue;
    wanted.push([botId, threadId]);
  }
  if (!wanted.length) return { written: 0 };
  const at = new Date().toISOString();
  try {
    ensureSigningKeyFor(keyLocation(opts));
    const written = updateLedger(artifactTrustPath(opts), (state) => {
      let added = 0;
      for (const [botId, threadId] of wanted) {
        const key = sessionRecordKey(botId, threadId);
        const prev = state.sessions[key];
        // A session entry is already tainted; only a round write may strengthen it to "round".
        if (prev && (kind !== "round" || prev.kind === "round")) continue;
        const entry = { kind, bot_id: botId, thread_id: threadId, at };
        const canonical = kind === "round" ? roundCanonical(entry) : sessionCanonical(entry);
        state.sessions[key] = { ...entry, mac: macToken(ARTIFACT_TRUST_FAMILY, canonical, keyLocation(opts)) };
        added += 1;
      }
      if (!added) return { write: false, value: 0 };
      return { doc: recordDoc(state, at), value: added };
    }, ledgerOptions(opts));
    return { written: Number(written) || 0 };
  } catch (err) {
    warnOnce(`${kind}-${err?.code || "write"}`, err?.message || String(err));
    return { written: 0, error: err?.code || "write" };
  }
}

/**
 * Record that (bot, thread) sessions saw untrusted text — rev 3's append-only taint ledger, written
 * BESIDE the DB rows the same event writes (`artifact_session_taint`), so a bot that deletes those
 * rows cannot make its next save look clean.
 * @returns {{written: number, error?: string}} pairs the ledger did not hold yet; never throws.
 */
export function recordSessionTaints(pairs = [], opts = {}) {
  return recordPairTaints("session", pairs, opts);
}

/**
 * Record that (bot, thread) pairs were sent an UNTRUSTED ROUND (rev 3b). A separate kind from
 * `session`: `isLocked` consults only round entries (plus the round rows), so a chat that merely read
 * outside text still receives trusted rounds while its own writes stay tainted.
 * @returns {{written: number, error?: string}} never throws.
 */
export function recordRoundTaints(pairs = [], opts = {}) {
  return recordPairTaints("round", pairs, opts);
}

/** Record ONE (bot, thread) pair as a session taint. Never throws. */
export function recordSessionTaint(botId, threadId, opts = {}) {
  if (!isArtifactId(botId) || !isArtifactId(threadId)) return false;
  const res = recordSessionTaints([[botId, threadId]], opts);
  if (res.error) return false;
  return true;
}

/** Record ONE (bot, thread) pair as an untrusted round. Never throws. */
export function recordRoundTaint(botId, threadId, opts = {}) {
  if (!isArtifactId(botId) || !isArtifactId(threadId)) return false;
  const res = recordRoundTaints([[botId, threadId]], opts);
  if (res.error) return false;
  return true;
}

/**
 * Drop every entry no live row can match any more (the store's retention pruned the version, or the
 * artifact was deleted), so the file never grows without bound: it is rewritten on every save, and the
 * size cap is a fail-closed cliff (an over-cap record proves nothing). Called by the boot on EVERY
 * start, never on a save path.
 *
 * THE ALLOW-LIST (rev 3): only the kinds in ARTIFACT_TRUST_PRUNABLE_KINDS may ever be removed. The
 * session ledger is append-only, and a kind this release does not know is carried through untouched,
 * so a newer release's entries are never dropped by an older boot.
 *
 * A REPORT ANCHOR is never removed here (lane A backlog 128): it outlives the rows it defends by
 * design, so "no live row matches it" is the state it exists for, not a reason to forget it. Nothing
 * in this module can tell an owner's deletion of an artifact from a bot's, so the anchor stays.
 *
 * @param {{versions: Iterable<string>, artifacts: Iterable<string>}} live `versionRecordKey(...)` values
 *   and live artifact ids
 * @returns {{prunedVersions: number, prunedTitles: number, error?: string}} Never throws.
 */
export function pruneArtifactTrustRecord({ versions = [], artifacts = [] } = {}, opts = {}) {
  const prunable = new Set(ARTIFACT_TRUST_PRUNABLE_KINDS);
  const keepVersions = new Set([...versions].map(String));
  const keepArtifacts = new Set([...artifacts].map(String));
  try {
    // Nothing usable to prune (missing, corrupt, over the cap): a prune never CREATES a record.
    if (readArtifactTrustRecord(opts).unusable) return { prunedVersions: 0, prunedTitles: 0 };
    return updateLedger(artifactTrustPath(opts), (state) => {
      let prunedVersions = 0;
      let prunedTitles = 0;
      if (prunable.has("version")) for (const key of Object.keys(state.versions)) {
        if (keepVersions.has(key)) continue;
        delete state.versions[key];
        prunedVersions += 1;
      }
      if (prunable.has("title")) for (const id of Object.keys(state.titles)) {
        if (keepArtifacts.has(id)) continue;
        delete state.titles[id];
        prunedTitles += 1;
      }
      if (!prunedVersions && !prunedTitles) return { write: false, value: { prunedVersions: 0, prunedTitles: 0 } };
      return { doc: recordDoc(state, new Date().toISOString()), value: { prunedVersions, prunedTitles } };
    }, ledgerOptions(opts));
  } catch (err) {
    warnOnce(`prune-${err?.code || "write"}`, err?.message || String(err));
    return { prunedVersions: 0, prunedTitles: 0, error: err?.code || "write" };
  }
}

/** (Re)install this module into the import-free seam. Done once on import; the seam keeps the first
 *  install (see `installArtifactTrust`), so a second copy of this module never swaps it out. */
export function installArtifactTrustRecord() {
  return installArtifactTrust({
    recordCleanVersion: (artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256) => recordCleanVersion(artifactId, n, contentHash, clearedBy, filesDigest, sourceSha256),
    recordCleanTitle: (artifactId, title) => recordCleanTitle(artifactId, title),
    isVersionClean: (artifactId, n, contentHash, filesDigest, sourceSha256) => isVersionClean(artifactId, n, contentHash, filesDigest, sourceSha256),
    isTitleClean: (artifactId, title) => isTitleClean(artifactId, title),
    recordReportArtifact: (artifactId, reportId) => recordReportArtifact(artifactId, reportId),
    recordReportVersion: (artifactId, reportId, n) => recordReportVersion(artifactId, reportId, n),
    reportAnchorOf: (artifactId) => reportAnchorOf(artifactId),
    recordSessionTaint: (botId, threadId) => recordSessionTaint(botId, threadId),
    recordRoundTaint: (botId, threadId) => recordRoundTaint(botId, threadId),
    isSessionTaintedOnHost: (botId, threadId) => isSessionTaintedOnHost(botId, threadId),
    isRoundTaintedOnHost: (botId, threadId) => isRoundTaintedOnHost(botId, threadId),
  });
}
installArtifactTrustRecord();