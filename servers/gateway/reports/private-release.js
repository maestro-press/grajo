/**
 * The owner's RELEASE for a private map layer: the sealed record that says "these private boundary sets may
 * leave Crow, for THIS destination, at THIS recipe revision".
 *
 * WHY A RELEASE AND NOT A REFUSAL. A boundary set can carry `audience: "private"` in its receipt
 * (`servers/shared/boundary-sets.js`) because its source's terms allow it in the owner's own household
 * reports and nowhere else. Every surface that would take such a layer outside Crow therefore has to know
 * whether the OWNER said yes for that destination and that revision. A release is that yes, and the only
 * thing that makes one count is the MAC: `crow.db` is bound read-write into every contained bot, so a
 * bot can delete a release (which means "ask again", and that fails closed) but can never forge one or
 * repoint one at another destination, revision or set.
 *
 * THE RECORD. `report_state` under the reserved prefix `private_release:<destination>:<scope>`
 * (`artifact-bridge.js` `RESERVED_STATE_PREFIXES`, so no recipe block may write it), one MAC under the
 * token-mac family `report:private-release` over the canonical JSON of `{v, reportId, destination, scope,
 * setIds, setDigests, ownerActor, grantedAt, generation}`. `scope` is the RECIPE REVISION (plan: private
 * membership changes only with the recipe or the receipts, and the set digests catch a receipt change), so
 * one release covers every version that revision produces.
 *
 * THE LEDGER, OUTSIDE crow.db. `<CROW_HOME>/secrets/report-private-releases.json` holds, per key
 * `<report>:<destination>:<scope>`, the generation that key accepted, whether it is `live` or `withdrawn`,
 * the set ids and digests it named, and when. It is read and written through the shared host-ledger engine
 * (`servers/shared/host-ledger.js`: an `O_NOFOLLOW` hardened read, an atomic 0600 write) under the
 * cross-process secrets lock (`secrets-file-lock.js`), exactly as `report-tap-generations.json` and
 * `report-request-marks.json` are. The generation is the anti-replay half: a release row restored from an
 * older copy of crow.db reads at a generation the ledger no longer accepts, and a copied-back row after a
 * withdrawal reads under a `withdrawn` entry. A MISSING or UNREADABLE ledger covers nothing.
 *
 * COVERAGE, one function (`privateReleaseCovers`): the drawn sets must be a SUBSET of the release's set
 * ids with matching digests, the row's MAC must verify at the ledger's live generation, and the digests are
 * the receipts as they stand NOW — so a set that turns private later, or a receipt replaced under a set the
 * owner allowed, is not covered and the owner is asked again.
 *
 * WHICH REVISION A RUN NAMED comes from the run's VERIFIED MAIL SEAL (`mail-seal.js` `recipeRev`), never from
 * `report_runs.recipe_rev`: crow.db is bot-writable, so a bot that rewrote that row could otherwise repoint a
 * run at another revision of a report the owner already released and carry the release across a recipe change.
 * A seal that does not verify, or that carries no revision (a record sealed before the key existed), is
 * `RECIPE_UNREADABLE` — the owner is asked again, and nothing is ever released implicitly.
 *
 * WHO MAY WRITE ONE: the owner only (`{kind: "owner"}`), from the dashboard page or the owner CLI. A
 * previous-reports-only project (`reports/private-only.js`) is never covered and never written.
 *
 * HOST-ONLY: this module holds the MAC key through `token-mac`, so no bot-reachable file may import it
 * (`tests/bot-seed-import-guard.test.js`). It is deliberately NOT imported by `layer-privacy.js`, which sits
 * on the artifacts bundle's load path: the bot/session surfaces keep their own strict judgement (see the
 * private engineering notes for the second round).
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { macToken, verifyMacValue } from "../../shared/token-mac.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { readLedgerFile, writeLedgerFile } from "../../shared/host-ledger.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { boundaryDirFor, isBoundarySetId } from "../../shared/boundary-sets.js";
import { readVerifiedRunSeal } from "../../shared/reports-seal-seam.js";
import { canonicalJson } from "./recipe-hash.js";
import { ensureReportLinkKey } from "./link-token.js";
import { reportIsPrivate } from "./private-only.js";
import {
  LINK_CAPABLE_DELIVERY_MODES, PRIVATE_LAYER, PRIVATE_LAYER_PUBLIC_LINK, boundarySetReceipt,
  privateSetsInRecipe, sealedSetAudience,
} from "./private-layers.js";
import {
  RECIPE_UNREADABLE, REPORT_GONE, SEAL_UNREADABLE, runPrivateLayerRefusal, sealOfVersion,
} from "./layer-privacy.js";
import { installPrivateReleaseImpl } from "../../shared/private-release-seam.js";
// Lane A (backlog 128): the host ANCHOR that says an artifact is a report's, whatever bot-writable crow.db
// says. It answers `report` / `damaged` / `ordinary` / `unlisted` / `pre-era`; the two judgements below
// refuse on DAMAGE and skip an artifact the anchor calls ordinary — and POST-ERA A RECORD FAULT IS DAMAGE
// FOR EVERY ARTIFACT (publish, publication and the non-owner read all refuse), so `ordinary` only ever
// means "the record is readable and nothing names this artifact". Owner reads never ask the anchor, and
// a pre-era home keeps the old rule (hole 1's tainted direction, never a refusal on a lost file).
import { ANCHOR_DAMAGED, ANCHOR_ORDINARY, reportArtifactAnchor } from "../../shared/report-anchor.js";
import { notePrivateLayerAsk } from "./private-layer-notices.js";
// The destination enum is shared with the artifacts bundle (which may not hold this module's key), so it
// lives in a key-free module and is re-exported here for the callers that already import from this file.
import {
  DEST_BLOG, DEST_BOT, DEST_EMAIL_FULL, DEST_GRANT, DEST_PUBLISH, DEST_SHARE_LINK,
  FIXED_RELEASE_DESTINATIONS, botDestination, destinationFamily, destinationSubject, grantDestination,
  isReleaseDestination, requesterOf,
} from "../../shared/private-layer-destinations.js";
export {
  DEST_BLOG, DEST_BOT, DEST_EMAIL_FULL, DEST_GRANT, DEST_PUBLISH, DEST_SHARE_LINK,
  FIXED_RELEASE_DESTINATIONS, botDestination, destinationFamily, destinationSubject, grantDestination,
  isReleaseDestination, requesterOf,
};

/** The token-mac family (MAC domain) of a private-layer release. */
export const PRIVATE_RELEASE_FAMILY = "report:private-release";

/** The reserved `report_state` key prefix a release lives under. */
export const PRIVATE_RELEASE_PREFIX = "private_release:";

/** The host ledger that owns each key's generation and its live/withdrawn state. */
export const PRIVATE_RELEASE_LEDGER_FILE = "report-private-releases.json";

/** The record's own version, inside the MAC. */
export const RELEASE_VERSION = 1;

/** The ledger document's version. */
export const LEDGER_VERSION = 1;

/** The two states one key's ledger entry may hold. */
export const RELEASE_LIVE = "live";
export const RELEASE_WITHDRAWN = "withdrawn";

/**
 * Every destination this round can release. A closed enum: the fixed four, plus `bot:<id>` and `grant:<id>`
 * (validated by `isReleaseDestination`). Anything else is refused.
 */
export const RELEASE_DESTINATIONS = FIXED_RELEASE_DESTINATIONS;


/** The refusal code go-live answers with when the owner has not chosen yet (or not for every destination). */
export const PRIVATE_LAYER_CHOICE = "private_layer_choice";

/** The refusal code a re-post answers with when what it shows no longer matches what it was shown. */
export const CONTENT_CHANGED = "content_changed";

/** The refusal code for a release asked of (or judged for) a private-reports-only project. */
export const PRIVATE_ONLY_PROJECT = "private_only_project";

/** The owner rule: nobody but the owner writes or withdraws a release. */
export const OWNER_ACTOR = Object.freeze({ kind: "owner" });

/** The largest ledger this module reads or writes (an entry is ~200 bytes; withdrawals are pruned by hand). */
export const MAX_RELEASE_LEDGER_BYTES = 4 * 1024 * 1024;

/** The most keys one ledger may hold; past it a write is refused rather than silently dropping entries. */
export const MAX_RELEASE_KEYS = 20000;

const DIGEST_RE = /^[0-9a-f]{64}$/;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function fail(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.code = code;
  if (detail) err.detail = detail;
  return err;
}

function homeOf(opts) {
  return opts && opts.crowHome ? opts.crowHome : resolveCrowHome();
}

function clockOf(now) {
  return Number.isFinite(Number(now)) ? Number(now) : Date.now();
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

function isMissingTable(err) {
  return /no such table/i.test(String(err == null ? "" : (err.message ?? err)));
}

/* ----------------------------------------------------------------------------- the key shapes */

/**
 * The scope of a release: the RECIPE REVISION as a plain decimal string, or "" for anything that is not a
 * positive whole number (a caller that cannot name a revision cannot ask for or write a release).
 *
 * @param {*} recipeRev
 * @returns {string}
 */
export function releaseScope(recipeRev) {
  const rev = Number(recipeRev);
  return Number.isSafeInteger(rev) && rev > 0 ? String(rev) : "";
}

/** The `report_state` key one release lives under. */
export function releaseStateKey(destination, scope) {
  return `${PRIVATE_RELEASE_PREFIX}${text(destination)}:${text(scope)}`;
}

/** The ledger key one release lives under. */
export function releaseLedgerKey(reportId, destination, scope) {
  return `${text(reportId)}:${text(destination)}:${text(scope)}`;
}

/** The sorted, deduplicated set ids of a caller's list (an id that is not one is dropped). */
function sortedIds(value) {
  const ids = new Set();
  for (const entry of Array.isArray(value) ? value : []) {
    if (isBoundarySetId(entry)) ids.add(entry);
  }
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A caller's `[{id, digest}]` as the canonical `[{id, digest}]`, sorted by id; null when any entry is bad. */
function sortedDigests(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Map();
  for (const entry of value) {
    if (entry == null || typeof entry !== "object") return null;
    const id = text(entry.id);
    const digest = text(entry.digest);
    if (!isBoundarySetId(id) || !DIGEST_RE.test(digest)) return null;
    const prior = seen.get(id);
    if (prior && prior !== digest) return null; // one set, one digest
    seen.set(id, digest);
  }
  return [...seen.entries()]
    .map(([id, digest]) => ({ id, digest }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The digests list as a plain map, for the subset test. */
function digestMap(digests) {
  const map = new Map();
  for (const entry of Array.isArray(digests) ? digests : []) map.set(text(entry.id), text(entry.digest));
  return map;
}

/* ------------------------------------------------------------------------------- the ledger */

function ledgerPathOf(home) {
  return join(home, "secrets", PRIVATE_RELEASE_LEDGER_FILE);
}

/**
 * The parsed ledger, or a refusal that says why nothing can be covered:
 *   `{entries}`  — one entry per key this home knows about (an absent file is an empty set of entries, which
 *                  covers nothing: nothing has been allowed yet);
 *   `{fault}`    — the file is there and cannot be used (not a private regular file of ours, not JSON, not
 *                  this version, or one entry that does not parse). FAIL CLOSED: nothing is covered.
 * Never throws.
 */
function readLedger(home) {
  let read;
  try {
    read = readLedgerFile(ledgerPathOf(home), {
      label: "private-release ledger", maxBytes: MAX_RELEASE_LEDGER_BYTES,
    });
  } catch {
    return { fault: "unreadable", entries: {} };
  }
  if (!read.exists) return { entries: {}, exists: false };
  if (read.unsafe || read.corrupt) return { fault: "unreadable", entries: {} };
  const doc = read.doc;
  if (doc.v !== LEDGER_VERSION || doc.entries == null || typeof doc.entries !== "object" || Array.isArray(doc.entries)) {
    return { fault: "unreadable", entries: {} };
  }
  const entries = {};
  for (const [key, raw] of Object.entries(doc.entries)) {
    const entry = parseLedgerEntry(raw);
    if (!entry || !key) return { fault: "unreadable", entries: {} };
    entries[key] = entry;
  }
  return { entries, exists: true };
}

/** One ledger entry, or null when it is not exactly the shape this module writes. */
function parseLedgerEntry(raw) {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = raw.state === RELEASE_LIVE || raw.state === RELEASE_WITHDRAWN ? raw.state : null;
  if (!state) return null;
  const gen = Number(raw.gen);
  if (!Number.isSafeInteger(gen) || gen < 1) return null;
  const setIds = sortedIds(raw.set_ids ?? raw.setIds);
  const digests = sortedDigests(raw.set_digests ?? raw.setDigests);
  if (!digests) return null;
  const at = Number(raw.at);
  return {
    gen,
    state,
    setIds,
    setDigests: digests,
    at: Number.isSafeInteger(at) && at > 0 ? at : 0,
  };
}

/** One ledger entry as it is stored (snake_case, so the file reads as data rather than as code shapes). */
function storedEntry(entry) {
  return {
    gen: entry.gen,
    state: entry.state,
    set_ids: entry.setIds,
    set_digests: entry.setDigests,
    at: entry.at,
  };
}

/**
 * Read-modify-write the ledger, with the cross-process secrets lock ALREADY HELD. The callback is
 * SYNCHRONOUS and returns the answer the write hands back. Throws `release_ledger_unusable` when the file is
 * there and cannot be used: a write never lands over a ledger nobody can read.
 *
 * `withSecretsFileLock` is not re-entrant (a second acquire on the same path queues behind the first and then
 * times out), so a caller that must judge and write in ONE critical section — `writeReleaseForArtifact` —
 * takes the lock itself and comes through here, never through `updateLedger`.
 */
function updateLedgerLocked(home, mutate) {
  const path = ledgerPathOf(home);
  const current = readLedger(home);
  if (current.fault) throw fail("release_ledger_unusable");
  const entries = { ...current.entries };
  const answer = mutate(entries);
  if (Object.keys(entries).length > MAX_RELEASE_KEYS) throw fail("release_ledger_full");
  writeLedgerFile(path, {
    v: LEDGER_VERSION,
    entries: Object.fromEntries(
      Object.entries(entries).map(([key, entry]) => [key, storedEntry(entry)]),
    ),
  });
  return answer;
}

/**
 * Read-modify-write the ledger under the cross-process secrets lock (`updateLedgerLocked`'s body, with the
 * lock taken here). Throws `release_ledger_unusable` / `release_ledger_full`.
 */
async function updateLedger(home, mutate) {
  return withSecretsFileLock(ledgerPathOf(home), () => updateLedgerLocked(home, mutate));
}

/* -------------------------------------------------------------------------------- the rows */

/**
 * One release row as this module reads it back: the parsed record (never its MAC), or null.
 * A record that is not this version's shape reads as null, which every caller treats as "not covered".
 */
async function readReleaseRow(db, reportId, destination, scope) {
  const { rows } = await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [text(reportId), releaseStateKey(destination, scope)],
  });
  if (!rows[0]) return null;
  let record;
  try {
    record = JSON.parse(text(rows[0].value_json));
  } catch {
    return null;
  }
  if (record == null || typeof record !== "object" || Array.isArray(record)) return null;
  return record;
}

/** The MAC'd field list of one release, from whatever the caller (or a stored record) hands in. */
function releaseFields(input) {
  return {
    v: RELEASE_VERSION,
    reportId: text(input.reportId),
    destination: text(input.destination),
    scope: text(input.scope),
    setIds: sortedIds(input.setIds),
    setDigests: sortedDigests(input.setDigests) || [],
    ownerActor: "owner",
    grantedAt: Number(input.grantedAt),
    generation: Number(input.generation),
  };
}

/** The MAC'd keys of one release record, and nothing else (a record carrying `mac` and exactly these). */
const RELEASE_FIELD_KEYS = Object.freeze([
  "v", "reportId", "destination", "scope", "setIds", "setDigests", "ownerActor", "grantedAt", "generation",
]);

/**
 * The verified shape of a stored record, or null. A record is this release's only when it carries exactly
 * the MAC'd fields (plus `mac`), every one of them with the type and the value this module writes: text that
 * is not the canonical serialization of its own parsed value has no second reading, so it is refused rather
 * than re-signed.
 */
function storedFieldsOf(record) {
  if (record == null || typeof record !== "object" || Array.isArray(record)) return null;
  if (record.v !== RELEASE_VERSION) return null;
  const keys = Object.keys(record).filter((key) => key !== "mac");
  if (keys.length !== RELEASE_FIELD_KEYS.length) return null;
  if (keys.some((key) => !RELEASE_FIELD_KEYS.includes(key))) return null;
  if (record.ownerActor !== "owner") return null;
  if (!Number.isSafeInteger(record.grantedAt) || record.grantedAt < 0) return null;
  if (!Number.isSafeInteger(record.generation) || record.generation < 1) return null;
  const fields = releaseFields(record);
  if (!fields.reportId || !isReleaseDestination(fields.destination) || !fields.scope) return null;
  if (!fields.setIds.length || fields.setIds.length !== fields.setDigests.length) return null;
  if (fields.setIds.length !== (Array.isArray(record.setIds) ? record.setIds.length : -1)) return null;
  if (fields.setDigests.length !== (Array.isArray(record.setDigests) ? record.setDigests.length : -1)) return null;
  const byId = digestMap(fields.setDigests);
  if (fields.setIds.some((id) => !byId.has(id))) return null;
  // Every stored value must be the one this module's own field list produces (sorted ids, sorted digests,
  // numbers as numbers): a record that says the same thing in another spelling is not this record.
  const expected = canonicalJson(releaseFields(record));
  const stored = canonicalJson({
    v: record.v,
    reportId: record.reportId,
    destination: record.destination,
    scope: record.scope,
    setIds: record.setIds,
    setDigests: record.setDigests,
    ownerActor: record.ownerActor,
    grantedAt: record.grantedAt,
    generation: record.generation,
  });
  return expected === stored ? fields : null;
}

/* -------------------------------------------------------------------------------- the report */

/** A report row as this module needs it (its project and its id), or a refusal code. Never throws. */
async function reportRowOf(db, reportId) {
  const id = text(reportId);
  if (!id) return { refusal: REPORT_GONE };
  try {
    const { rows } = await db.execute({
      sql: "SELECT id, project_id FROM reports WHERE id = ?", args: [id],
    });
    if (!rows[0]) return { refusal: REPORT_GONE };
    return { row: { id: text(rows[0].id), project_id: rows[0].project_id ?? null } };
  } catch (err) {
    return { refusal: isMissingTable(err) ? REPORT_GONE : RECIPE_UNREADABLE };
  }
}

function dirOfReport(report) {
  const projectId = Number(report == null ? NaN : report.project_id ?? report.projectId);
  return Number.isSafeInteger(projectId) && projectId > 0 ? boundaryDirFor(projectId) : null;
}

/**
 * The destinations a report's OWN delivery rule reaches: `email_full` when the mail carries the report body
 * (`email_full`, `both`), `share_link` when any recipient's tier mints a public `/r/<token>` (`a` or `b`,
 * a recipient's own tier else the report's default). A `crow_only` or `dashboard` report reaches none.
 *
 * @param {object} report a report row (snake_case) or a live set (camelCase)
 * @param {object[]} [recipients] the report's recipients (own tier, else the report default)
 * @returns {string[]} the reached destinations, in `RELEASE_DESTINATIONS` order
 */
export function reachedDestinations(report, recipients = []) {
  if (report == null || typeof report !== "object") return [];
  const mode = text(report.delivery_mode ?? report.deliveryMode).trim();
  // `crow_only` and `dashboard` mail nobody at all (`private-layers.js` `deliveryCanMintPublicLink`), so
  // nothing they carry can leave Crow: no destination is reached and the owner is not asked.
  if (!LINK_CAPABLE_DELIVERY_MODES.includes(mode)) return [];
  const reached = [];
  if (mode === "email_full" || mode === "both") reached.push(DEST_EMAIL_FULL);
  const tiers = [];
  const fallback = text(report.comment_tier_default ?? report.commentTierDefault).trim();
  if (fallback) tiers.push(fallback);
  for (const recipient of Array.isArray(recipients) ? recipients : []) {
    if (recipient == null) continue;
    const own = text(recipient.commentTier ?? recipient.comment_tier).trim();
    if (own) tiers.push(own);
  }
  if (tiers.some((tier) => tier === "a" || tier === "b")) reached.push(DEST_SHARE_LINK);
  return reached;
}

/* ----------------------------------------------------------------------------- the judgement */

/**
 * DOES A RELEASE COVER THIS? The one judgement every surface asks: a private map layer may leave Crow for
 * `destination` at `recipeRev` only when
 *
 *   1. the report is not a private-reports-only project,
 *   2. the host ledger has a LIVE entry for `<report>:<destination>:<revision>`, and
 *   3. the stored release row's MAC verifies, at exactly that entry's generation, over exactly that
 *      destination, revision, set ids and set digests, and
 *   4. every drawn set is one the release names, with the SAME digest.
 *
 * `drawnSets` is `[{id, digest}]` from the SEAL (its `boundarySets`, each judged private as the receipts
 * stand now, with the receipt's sha256). An empty drawn list, a set with no digest and a set the release
 * does not name are all "not covered": fail closed, always.
 *
 * A MISSING or UNREADABLE ledger covers nothing, and this never throws.
 *
 * @param {object} db a libsql-shaped client
 * @param {{report: object|null, destination: string, recipeRev: *, drawnSets: {id: string, digest: string}[],
 *   crowHome?: string}} input
 * @returns {Promise<boolean>}
 */
export async function privateReleaseCovers(db, {
  report = null, destination, recipeRev, drawnSets, crowHome,
} = {}) {
  try {
    if (report == null || typeof report !== "object") return false;
    const reportId = text(report.id);
    if (!reportId) return false;
    if (!isReleaseDestination(destination)) return false;
    const scope = releaseScope(recipeRev);
    if (!scope) return false;
    const drawn = sortedDigests(drawnSets);
    if (!drawn || !drawn.length) return false;
    if (await reportIsPrivate(db, report)) return false;

    const ledger = readLedger(homeOf({ crowHome }));
    if (ledger.fault) return false;
    const entry = ledger.entries[releaseLedgerKey(reportId, destination, scope)];
    if (!entry || entry.state !== RELEASE_LIVE) return false;

    const record = await readReleaseRow(db, reportId, destination, scope);
    const fields = storedFieldsOf(record);
    if (!fields) return false;
    if (fields.reportId !== reportId || fields.destination !== destination || fields.scope !== scope) return false;
    if (fields.generation !== entry.gen) return false;
    if (!verifyMacValue(PRIVATE_RELEASE_FAMILY, canonicalJson(fields), record.mac).ok) return false;
    // The ledger is the authority on WHICH sets the owner allowed; the row's MAC covers the same lists, so a
    // row and an entry that disagree are not a release this module trusts.
    if (canonicalJson(fields.setIds) !== canonicalJson(entry.setIds)) return false;
    if (canonicalJson(fields.setDigests) !== canonicalJson(entry.setDigests)) return false;

    const allowed = digestMap(fields.setDigests);
    for (const set of drawn) {
      if (!allowed.has(set.id)) return false;
      if (allowed.get(set.id) !== set.digest) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The private boundary sets a RUN drew, as its verified seal names them, judged against the receipts as they
 * stand NOW: `[{id, title, digest}]`, where a set with no readable receipt carries `digest: null` (it can be
 * shown, never covered).
 *
 *   `{ok: true, trigger, sets, preview}`  — the seal verified;
 *   `{ok: false, refusal}`                — no verified record, or it says something this module will not act
 *                                           on (`SEAL_UNREADABLE`, `PRIVATE_LAYER` for a preview record).
 * Never throws.
 */
async function drawnSetsOfRun(db, { report, runId }) {
  const reportId = text(report == null ? "" : report.id);
  const run = text(runId);
  if (!reportId || !run) return { ok: false, refusal: REPORT_GONE };
  const sealed = await readVerifiedRunSeal(db, { reportId, runId: run });
  if (!sealed.ok) return { ok: false, refusal: SEAL_UNREADABLE };
  const trigger = text(sealed.fields.trigger);
  const ids = Array.isArray(sealed.fields.boundarySets) ? sealed.fields.boundarySets : [];
  const dir = dirOfReport(report);
  const sets = [];
  for (const id of ids) {
    if (!isBoundarySetId(id)) return { ok: false, refusal: SEAL_UNREADABLE };
    if (dir != null && dir !== "" && !sealedSetAudience(dir, id)) continue;
    const receipt = boundarySetReceipt(dir, id);
    sets.push({
      id,
      title: receipt && receipt.title ? receipt.title : null,
      digest: receipt && receipt.digest ? receipt.digest : null,
    });
  }
  return { ok: true, trigger, sets, preview: trigger === "preview" };
}

/**
 * THE ONE REFUSAL a surface that takes a run outside Crow asks: `null` when the run drew no private set, or
 * when the owner released every private set it drew for this destination at its recipe revision; the refusal
 * code otherwise (`PRIVATE_LAYER`, or the judgement's own `SEAL_UNREADABLE`/`RECIPE_UNREADABLE`).
 *
 * A run whose record cannot be verified, whose SEAL names no recipe revision and a PREVIEW run are all
 * refusals, whatever the ledger says: the revision is taken from the seal (`runRevisionOf`), never from
 * `report_runs.recipe_rev`.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, destination: string, crowHome?: string}} input
 * @returns {Promise<string|null>}
 */
export async function runReleaseRefusal(db, { reportId, runId, destination, crowHome } = {}) {
  try {
    const refused = await runPrivateLayerRefusal(db, { reportId, runId });
    if (!refused) return null;
    if (refused !== PRIVATE_LAYER) return refused;
    if (!isReleaseDestination(destination)) return PRIVATE_LAYER;
    const found = await reportRowOf(db, reportId);
    if (found.refusal) return found.refusal;
    const drawn = await drawnSetsOfRun(db, { report: found.row, runId });
    if (!drawn.ok) return drawn.refusal || PRIVATE_LAYER;
    // A PREVIEW never authorises a send or a link: its record exists only so a reader can judge what it drew.
    if (drawn.preview) return PRIVATE_LAYER;
    if (!drawn.sets.length) return PRIVATE_LAYER; // it drew something private this module cannot name
    if (drawn.sets.some((set) => !set.digest)) return PRIVATE_LAYER; // nothing to pin: never covered
    const runRow = await runRevisionOf(db, { reportId, runId });
    if (!runRow.ok) return runRow.refusal;
    const covered = await privateReleaseCovers(db, {
      report: found.row, destination, recipeRev: runRow.recipeRev, drawnSets: drawn.sets, crowHome,
    });
    return covered ? null : PRIVATE_LAYER;
  } catch {
    return PRIVATE_LAYER;
  }
}

/**
 * WHAT A SEND OR A RESEND HAS TO TELL THE OWNER ABOUT ONE RUN: the private layers it drew (titles as the
 * receipts stand now) and which of the destinations it would have reached are NOT allowed. `destinations` is
 * empty when there is nothing to say (the run drew nothing private, or the owner released every destination
 * asked about). Never throws: a run whose record cannot be read answers with no titles and every destination
 * it was asked about, which rings the owner rather than going quiet.
 *
 * A notice built from this carries the report id ONLY (no release, no button): the owner opens the report and
 * chooses there.
 *
 * @param {object} db
 * @param {{report: object|null, runId: string, destinations?: string[], crowHome?: string}} input
 * @returns {Promise<{layers: {id: string, title: string|null}[], destinations: string[]}>}
 */
export async function privateLayerGap(db, {
  report = null, runId, destinations = RELEASE_DESTINATIONS, crowHome,
} = {}) {
  const asked = (Array.isArray(destinations) ? destinations : RELEASE_DESTINATIONS)
    .filter(isReleaseDestination);
  try {
    const reportId = text(report == null ? "" : report.id);
    if (!reportId || !text(runId)) return { layers: [], destinations: asked };
    const found = await reportRowOf(db, reportId);
    if (found.refusal) return { layers: [], destinations: asked };
    const refused = await runPrivateLayerRefusal(db, { reportId, runId });
    if (!refused) return { layers: [], destinations: [] };
    const drawn = await drawnSetsOfRun(db, { report: found.row, runId });
    const layers = drawn.ok ? drawn.sets.map((set) => ({ id: set.id, title: set.title })) : [];
    if (!drawn.ok || drawn.preview) return { layers, destinations: asked };
    if (!drawn.sets.length || drawn.sets.some((set) => !set.digest)) {
      return { layers, destinations: asked };
    }
    const revision = await runRevisionOf(db, { reportId, runId });
    if (!revision.ok) return { layers, destinations: asked };
    const blocked = [];
    for (const destination of asked) {
      const covered = await privateReleaseCovers(db, {
        report: found.row, destination, recipeRev: revision.recipeRev, drawnSets: drawn.sets, crowHome,
      });
      if (!covered) blocked.push(destination);
    }
    return { layers, destinations: blocked };
  } catch {
    return { layers: [], destinations: asked };
  }
}

/** The recipe revision one run's VERIFIED SEAL names, or null when the seal does not verify or names none (a
 * caller that only needs it for a notice's cap, never for a judgement). Never throws. */
export async function runRecipeRevision(db, { reportId, runId } = {}) {
  const found = await runRevisionOf(db, { reportId, runId });
  return found.ok ? found.recipeRev : null;
}

/**
 * THE RECIPE REVISION ONE RUN NAMED, taken ONLY from its VERIFIED seal (`mail-seal.js` `recipeRev`, through the
 * import-free seam) — never from `report_runs.recipe_rev`, which is bot-writable: a bot that rewrote that row
 * could otherwise repoint a run at another revision of a report the owner already released and carry that
 * release across a recipe change, which is meant to ask the owner again.
 *
 * The run row is read for ONE answer only: `REPORT_GONE` when no run row exists at all. A seal that does not
 * verify, or that verifies but carries no valid `recipeRev` (a record sealed before the key existed), is
 * `RECIPE_UNREADABLE` — fail closed, so every caller treats the run as NOT covered and the owner is asked again.
 * Never throws.
 */
async function runRevisionOf(db, { reportId, runId }) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT 1 AS present FROM report_runs WHERE id = ? AND report_id = ?",
      args: [text(runId), text(reportId)],
    });
    if (!rows[0]) return { ok: false, refusal: REPORT_GONE };
  } catch {
    return { ok: false, refusal: RECIPE_UNREADABLE };
  }
  const sealed = await readVerifiedRunSeal(db, { reportId: text(reportId), runId: text(runId) });
  if (!sealed.ok) return { ok: false, refusal: RECIPE_UNREADABLE };
  const recipeRev = sealed.fields == null ? null : sealed.fields.recipeRev;
  // A sealed revision has to be a plain positive whole number: anything else names no revision this module can
  // scope a release to.
  if (typeof recipeRev !== "number" || !releaseScope(recipeRev)) {
    return { ok: false, refusal: RECIPE_UNREADABLE };
  }
  return { ok: true, recipeRev };
}

/* -------------------------------------------------------------------------- the go-live tuple */

/**
 * The private boundary sets ONE RECIPE REVISION of the report draws, with their titles and receipt digests:
 * `{layers, recipeRev, setIds, setDigests, unreleasable}`, or null when there is no readable revision or it
 * names no private set. `unreleasable` means at least one drawn set has no receipt to pin, so no release can
 * name it. Nothing here decides about a destination: `privateLayerChoiceFor` adds those.
 *
 * `recipeRev` defaults to the report's HEAD revision (what a go-live seals); the owner's page passes the
 * revision its latest RUN used, which is what a held delivery is actually about.
 *
 * @param {object} db
 * @param {{report: object, recipeRev?: *}} input
 * @returns {Promise<{layers: {id: string, title: string|null}[], recipeRev: number, setIds: string[],
 *   setDigests: {id: string, digest: string}[], unreleasable: boolean}|null>}
 */
export async function privateRevisionLayers(db, { report, recipeRev: asked } = {}) {
  if (report == null || typeof report !== "object") return null;
  const recipeRev = Number(asked === undefined ? report.recipe_rev : asked);
  if (!Number.isSafeInteger(recipeRev) || recipeRev < 1) return null;
  const revision = await readRecipe(db, text(report.id), recipeRev);
  if (!revision) return null;
  const layers = privateSetsInRecipe(revision, dirOfReport(report));
  if (!layers.length) return null;
  const setIds = layers.map((layer) => layer.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const setDigests = layers
    .filter((layer) => layer.digest)
    .map((layer) => ({ id: layer.id, digest: layer.digest }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    layers: layers.map((layer) => ({ id: layer.id, title: layer.title })),
    recipeRev,
    setIds,
    setDigests,
    unreleasable: setDigests.length !== setIds.length,
  };
}

/**
 * The digest that binds the owner's answer to what the page showed: sha256 over the canonical JSON of
 * `{layers, destinations, recipeRev, setIds, setDigests}`.
 */
export function releaseChoiceDigest(tuple) {
  return sha256Hex(canonicalJson({
    layers: tuple.layers,
    destinations: tuple.destinations,
    recipeRev: tuple.recipeRev,
    setIds: tuple.setIds,
    setDigests: tuple.setDigests,
  }));
}

/**
 * What go-live SHOWS the owner before a private layer may leave Crow: the private sets the recipe revision
 * draws (id and title, titles as they are on the receipt), the destinations that revision's delivery reaches,
 * the revision itself, the sorted set ids and their receipt digests — and a digest over exactly that tuple.
 *
 * `null` when there is nothing to choose: no readable revision, no private set, or no reached destination
 * (`crow_only`, `dashboard`, or a mailing rule whose every recipient opens the report inside Crow).
 * A layer with no readable receipt is listed with `digest: null`, and `unreleasable` says the owner cannot be
 * given a yes for it (`approvals.js` keeps its hard refusal then: there is nothing to pin).
 *
 * @param {object} db
 * @param {{report: object, recipients?: object[], recipeRev?: *}} input
 * @returns {Promise<{layers: {id: string, title: string|null}[], destinations: string[], recipeRev: number,
 *   setIds: string[], setDigests: {id: string, digest: string}[], digest: string,
 *   unreleasable: boolean}|null>}
 */
export async function privateLayerChoiceFor(db, { report, recipients = [], recipeRev, runId } = {}) {
  if (report == null || typeof report !== "object") return null;
  const destinations = reachedDestinations(report, recipients);
  if (!destinations.length) return null;
  // WHAT THE OWNER IS SHOWN IS WHAT A RUN SEALED, where a run exists (plan L1): the layer titles come from its
  // verified `boundarySets`, so a later edit to the recipe rows cannot change the list under a digest the
  // owner already read. A preview record never does this (`privateRunChoice` refuses one), and a run whose
  // record cannot be read falls back to the revision — which is what go-live's own dialog has always used.
  if (text(runId)) {
    const fromRun = await privateRunChoice(db, { report, runId, destinations });
    if (fromRun) return fromRun;
  }
  const drawn = await privateRevisionLayers(db, { report, recipeRev });
  if (!drawn) return null;
  const tuple = { ...drawn, destinations };
  return { ...tuple, digest: releaseChoiceDigest(tuple) };
}

/**
 * WHAT ONE RUN'S VERSION NEEDS TO LEAVE CROW, for a destination that is not the report's own delivery: the
 * private sets the run drew, taken from what its SEAL names (`drawnSetsOfRun`), with each set's title and the
 * receipt digest as they stand now, and a digest over exactly the tuple the caller shows. `null` when the run
 * drew nothing private, `unreleasable` when a drawn set has no receipt to pin.
 *
 * `destinations` defaults to the one destination the caller is asking for, so the same digest function
 * (`releaseChoiceDigest`) binds both the go-live dialog and a publish asked for by one path.
 *
 * @param {object} db
 * @param {{report: object, runId: string, destinations?: string[]}} input
 * @returns {Promise<{layers: {id: string, title: string|null}[], destinations: string[], recipeRev: number,
 *   setIds: string[], setDigests: {id: string, digest: string}[], digest: string,
 *   unreleasable: boolean}|null>}
 */
export async function privateRunChoice(db, { report, runId, destinations = [] } = {}) {
  if (report == null || typeof report !== "object") return null;
  const asked = (Array.isArray(destinations) ? destinations : []).filter(isReleaseDestination);
  if (!asked.length) return null;
  const drawn = await drawnSetsOfRun(db, { report, runId });
  if (!drawn.ok || drawn.preview) return null;
  if (!drawn.sets.length) return null;
  const revision = await runRevisionOf(db, { reportId: text(report.id), runId });
  if (!revision.ok) return null;
  const setIds = drawn.sets.map((set) => set.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const setDigests = drawn.sets
    .filter((set) => set.digest)
    .map((set) => ({ id: set.id, digest: set.digest }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const tuple = {
    layers: drawn.sets.map((set) => ({ id: set.id, title: set.title })),
    destinations: asked,
    recipeRev: Number(revision.recipeRev),
    setIds,
    setDigests,
  };
  return {
    ...tuple,
    digest: releaseChoiceDigest(tuple),
    unreleasable: setDigests.length !== setIds.length,
  };
}

/** One stored recipe revision's parsed recipe, or null when there is none or it does not parse. */
async function readRecipe(db, reportId, rev) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT recipe_json FROM report_recipe_revisions WHERE report_id = ? AND rev = ?",
      args: [reportId, Number(rev)],
    });
    const raw = text(rows[0] == null ? "" : rows[0].recipe_json);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------------------------- the writes */

function requireOwner(actor) {
  if (!actor || typeof actor !== "object" || actor.kind !== "owner") throw fail("owner_only");
  return actor;
}

/**
 * WRITE ONE RELEASE: the owner's yes for one destination at one recipe revision, over the sets the owner
 * was shown and their digests. Owner only, and never for a private-reports-only project.
 *
 * THE LEDGER GOES FIRST and the row second (it is the LEDGER that hands out the generation this write is
 * made at): a ledger write that fails leaves no row, and a row written without its ledger entry is a row
 * nothing accepts — the safe side, either way. The same call twice writes a NEW generation, so an older row
 * restored from a copy of crow.db reads below it and is refused.
 *
 * @param {object} db
 * @param {{report: object, destination: string, recipeRev: *, setIds?: string[],
 *   setDigests: {id: string, digest: string}[], actor: object, now?: number, crowHome?: string}} input
 * @returns {Promise<{destination: string, scope: string, generation: number, setIds: string[],
 *   setDigests: {id: string, digest: string}[]}>}
 * @throws {Error} `owner_only` | `bad_input` | `private_only_project` | `release_ledger_unusable`
 *   | `release_ledger_full`
 */
export async function writeRelease(db, input = {}) {
  const home = homeOf({ crowHome: input.crowHome });
  return withSecretsFileLock(ledgerPathOf(home), () => writeReleaseUnderLock(db, home, input));
}

/**
 * `writeRelease` with the ledger lock ALREADY HELD. Only a caller that judges and writes inside one critical
 * section comes through here (`writeReleaseForArtifact`); `withSecretsFileLock` is not re-entrant, so calling
 * the exported `writeRelease` from inside that section would wait on itself.
 *
 * @param {object} db
 * @param {string} home the crow home whose release ledger is locked
 * @param {object} input `writeRelease`'s input, minus `crowHome`
 * @returns {Promise<{destination: string, scope: string, generation: number, setIds: string[],
 *   setDigests: {id: string, digest: string}[]}>}
 */
async function writeReleaseUnderLock(db, home, {
  report = null, destination, recipeRev, setIds, setDigests, actor, now,
} = {}) {
  requireOwner(actor);
  if (report == null || typeof report !== "object" || !text(report.id)) throw fail("bad_input", "report");
  if (!isReleaseDestination(destination)) throw fail("bad_input", "destination");
  const scope = releaseScope(recipeRev);
  if (!scope) throw fail("bad_input", "recipeRev");
  const digests = sortedDigests(setDigests);
  if (!digests || !digests.length) throw fail("bad_input", "setDigests");
  const ids = sortedIds(setIds == null ? digests.map((entry) => entry.id) : setIds);
  if (!ids.length || ids.length !== digests.length) throw fail("bad_input", "setIds");
  const named = digestMap(digests);
  if (ids.some((id) => !named.has(id))) throw fail("bad_input", "setIds");
  if (await reportIsPrivate(db, report)) throw fail(PRIVATE_ONLY_PROJECT);

  const reportId = text(report.id);
  const key = releaseLedgerKey(reportId, destination, scope);
  const at = clockOf(now);
  // The LEDGER first: it hands out the generation this write is made at, and a row written without it (a
  // ledger write that failed) is a row nothing accepts. A withdrawal keeps counting from the same place, so
  // an older row can never be restored into a live slot.
  const placed = updateLedgerLocked(home, (entries) => {
    const prior = entries[key];
    const priorGen = prior && Number.isSafeInteger(prior.gen) ? prior.gen : 0;
    const generation = priorGen + 1;
    entries[key] = { gen: generation, state: RELEASE_LIVE, setIds: ids, setDigests: digests, at };
    return { generation };
  });
  const generation = placed.generation;
  const fields = releaseFields({
    reportId, destination, scope, setIds: ids, setDigests: digests, grantedAt: at, generation,
  });
  // The token-mac key, created only on a true first boot (`link-token.js`), the same one every report seal
  // is minted under: a release that cannot be signed is never written, and the ledger entry then covers a row
  // nobody has.
  await ensureReportLinkKey(db);
  const mac = macToken(PRIVATE_RELEASE_FAMILY, canonicalJson(fields));
  await db.execute({
    sql: `INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(report_id, key) DO UPDATE SET value_json = excluded.value_json,
            updated_at = excluded.updated_at`,
    args: [reportId, releaseStateKey(destination, scope), canonicalJson({ ...fields, mac }), at],
  });
  return { destination, scope, generation, setIds: ids, setDigests: digests };
}

/** Every release row of one report, keyed by `<destination>:<scope>` (never throws; a read fault is empty). */
async function releaseRowsOf(db, reportId) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT key, value_json, updated_at FROM report_state WHERE report_id = ? AND key LIKE ?",
      args: [text(reportId), `${PRIVATE_RELEASE_PREFIX}%`],
    });
    const out = new Map();
    for (const row of rows) {
      const key = text(row.key).slice(PRIVATE_RELEASE_PREFIX.length);
      const at = Number(row.updated_at);
      out.set(key, { valueJson: text(row.value_json), at: Number.isSafeInteger(at) ? at : 0 });
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * WITHDRAW ONE RELEASE: the ledger entry goes `withdrawn` FIRST (at a fresh generation, so nothing at the old
 * one can be restored into a live slot), and only then is the row deleted. The row is deleted even when the
 * ledger had no live entry, because a withdrawal is an instruction about the future, not a report about the
 * past: every later send, link and read at that key is refused from then on.
 *
 * @param {object} db
 * @param {{reportId: string, destination: string, recipeRev: *, actor: object, now?: number,
 *   crowHome?: string}} input
 * @returns {Promise<{destination: string, scope: string, generation: number, wasLive: boolean}>}
 * @throws {Error} `owner_only` | `bad_input` | `release_ledger_unusable` | `release_ledger_full`
 */
export async function withdrawRelease(db, {
  reportId, destination, recipeRev, actor, now, crowHome,
} = {}) {
  requireOwner(actor);
  const id = text(reportId);
  if (!id) throw fail("bad_input", "reportId");
  if (!isReleaseDestination(destination)) throw fail("bad_input", "destination");
  const scope = releaseScope(recipeRev);
  if (!scope) throw fail("bad_input", "recipeRev");
  const home = homeOf({ crowHome });
  const key = releaseLedgerKey(id, destination, scope);
  const at = clockOf(now);
  const answer = await updateLedger(home, (entries) => {
    const prior = entries[key];
    const priorGen = prior && Number.isSafeInteger(prior.gen) ? prior.gen : 0;
    const generation = priorGen + 1;
    const wasLive = prior != null && prior.state === RELEASE_LIVE;
    entries[key] = {
      gen: generation,
      state: RELEASE_WITHDRAWN,
      setIds: prior ? prior.setIds : [],
      setDigests: prior ? prior.setDigests : [],
      at,
    };
    return { generation, wasLive };
  });
  try {
    await db.execute({
      sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?",
      args: [id, releaseStateKey(destination, scope)],
    });
  } catch {
    // A row that could not be deleted is refused by the ledger anyway (it is `withdrawn`, not `live`).
  }
  return { destination, scope, generation: answer.generation, wasLive: answer.wasLive };
}

/** Does this stored row verify, at this ledger entry's generation? Never throws. */
function rowVerifiesAt(record, entry, destination, scope, reportId) {
  if (!record || !entry || entry.state !== RELEASE_LIVE) return false;
  try {
    const parsed = JSON.parse(record.valueJson);
    const fields = storedFieldsOf(parsed);
    if (!fields) return false;
    if (fields.reportId !== reportId || fields.destination !== destination || fields.scope !== scope) return false;
    if (fields.generation !== entry.gen) return false;
    return verifyMacValue(PRIVATE_RELEASE_FAMILY, canonicalJson(fields), parsed.mac).ok === true;
  } catch {
    return false;
  }
}

/**
 * Every key this home has for one report, live ones and withdrawn ones, with what the owner needs to decide:
 * the destination, the recipe revision, the generation, the layer titles as the receipts stand NOW, when it
 * was written, whether it is live in the ledger, and whether the row beside it still verifies at that
 * generation (`verified`). A live entry whose row is gone or does not verify is `verified: false`, which is
 * a key that covers nothing: the page shows it as such rather than pretending.
 *
 * Never throws: an unreadable ledger answers `{entries: [], fault}`.
 *
 * @param {object} db
 * @param {{report: object, crowHome?: string}} input
 * @returns {Promise<{entries: object[], fault: string|null}>}
 */
export async function listReleases(db, { report = null, crowHome } = {}) {
  const reportId = text(report == null ? "" : report.id);
  if (!reportId) return { entries: [], fault: null };
  const ledger = readLedger(homeOf({ crowHome }));
  const dir = dirOfReport(report);
  const rows = await releaseRowsOf(db, reportId);
  const entries = [];
  const prefix = `${reportId}:`;
  for (const [key, entry] of Object.entries(ledger.entries)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    // The scope is the LAST colon's tail: a `bot:<id>` destination contains a colon of its own.
    const cut = rest.lastIndexOf(":");
    if (cut <= 0) continue;
    const destination = rest.slice(0, cut);
    const scope = rest.slice(cut + 1);
    if (!isReleaseDestination(destination) || !releaseScope(scope)) continue;
    const layers = [];
    for (const id of entry.setIds) {
      const receipt = boundarySetReceipt(dir, id);
      layers.push({ id, title: receipt && receipt.title ? receipt.title : null });
    }
    entries.push({
      destination,
      scope,
      recipeRev: Number(scope),
      generation: entry.gen,
      state: entry.state,
      verified: rowVerifiesAt(rows.get(`${destination}:${scope}`), entry, destination, scope, reportId),
      at: entry.at,
      layers,
    });
  }
  entries.sort((a, b) => (a.at === b.at ? (a.destination < b.destination ? -1 : 1) : b.at - a.at));
  return { entries, fault: ledger.fault || null };
}

/**
 * THE RUNS ONE ARTIFACT'S VERSIONS CAME FROM, taken ONLY from a VERIFIED seal that names each version (round
 * 3, item 1). `report_versions` is bot-writable, so a mapping row is a QUESTION, never an answer: a run
 * counts only when its record verifies (MAC, report, run) and its sealed `artifactId`/`n` are that version
 * (`layer-privacy.js` `sealOfVersion`), and only when it sealed the boundary sets it drew. A row nothing
 * accounts for, a preview record and a record with no `boundarySets` are all SKIPPED — never stood in for by a
 * recipe row, which is bot-writable too.
 *
 * @param {object} db
 * @param {{artifactId: string}} input
 * @returns {Promise<{runs: object[], refused: number, unpinnable?: boolean, privateOnly?: boolean}>} `runs`
 *   each carry the report row, the run's recipe revision, the private layers it drew with their receipt digests,
 *   and the sorted ids/digests a release would name; `privateOnly` says a report behind one of them may leave
 *   Crow for nothing at all, and `unpinnable` says a run drew a private set with no readable receipt (there is
 *   nothing to pin, so no release can cover what it drew).
 */
async function artifactSealedRuns(db, { artifactId } = {}) {
  let rows = [];
  try {
    ({ rows } = await db.execute({
      sql: "SELECT report_id, run_id, n FROM report_versions WHERE artifact_id = ?", args: [text(artifactId)],
    }));
  } catch {
    return { runs: [], refused: 0 };
  }
  const runs = [];
  let refused = 0;
  let unpinnable = false;
  for (const row of rows) {
    const reportId = text(row.report_id);
    const runId = text(row.run_id);
    if (!reportId || !runId) { refused += 1; continue; }
    const found = await reportRowOf(db, reportId);
    if (found.refusal) { refused += 1; continue; }
    if (await reportIsPrivate(db, found.row)) return { runs, refused, unpinnable, privateOnly: true };
    const { names } = await sealOfVersion(db, { reportId, runId, artifactId: text(artifactId), n: row.n });
    if (!names) { refused += 1; continue; }
    const drawn = await drawnSetsOfRun(db, { report: found.row, runId });
    if (!drawn.ok || drawn.preview) { refused += 1; continue; }
    // A record that names NO set (sealed before `boundarySets` existed) contributes nothing: it says nothing a
    // release could cover. A set with no receipt to pin is different — something private WAS drawn, and no
    // release can name it, so the whole artifact is unpinnable.
    if (!drawn.sets.length) continue;
    if (drawn.sets.some((set) => !set.digest)) { unpinnable = true; refused += 1; continue; }
    const revision = await runRevisionOf(db, { reportId, runId });
    if (!revision.ok) { refused += 1; continue; }
    const setIds = [...new Set(drawn.sets.map((set) => set.id))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const setDigests = drawn.sets
      .map((set) => ({ id: set.id, digest: set.digest }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    runs.push({
      report: found.row,
      reportId,
      runId,
      recipeRev: revision.recipeRev,
      layers: drawn.sets.map((set) => ({ id: set.id, title: set.title })),
      setIds,
      setDigests,
    });
  }
  return { runs, refused, unpinnable };
}

/** The destinations a PUBLISH reaches: they are judged strictly (`publishEvidenceDamaged`, #366). */
const PUBLISH_GATE_DESTINATIONS = Object.freeze([DEST_PUBLISH, DEST_BLOG]);

/** The versions a mapping row must account for: every version but the artifact's first (`n > 1`), exactly the
 *  strays query the bot read path uses (`layer-privacy.js` `artifactPrivateLayerRefusal`). */
const STRAY_VERSION_SQL = `SELECT COUNT(*) AS n FROM artifact_versions av
   WHERE av.artifact_id = ? AND av.n > 1
     AND NOT EXISTS (SELECT 1 FROM report_versions rv
                      WHERE rv.artifact_id = av.artifact_id AND rv.n = av.n)`;

/** One evidence read: `{rows}` for an answer, `{rows: [], error: true}` when it could not be answered at all. */
async function evidenceRead(db, sql, args) {
  try {
    const { rows } = await db.execute({ sql, args });
    return { rows: Array.isArray(rows) ? rows : [] };
  } catch {
    return { rows: [], error: true };
  }
}

/**
 * IS THIS ARTIFACT A REPORT'S AT ALL, and can that be answered? Any `report_versions` row of ANY version, or
 * a report that still names it as its own primary artifact (`reports.artifact_id`, the column a go-live seal
 * covers), says yes. Both rows are bot-writable, so a MISSING row is never an answer by itself: a bot deleting
 * the one row that said whose artifact this is must not make it ordinary (#366).
 *
 * A MISSING or unreadable table is `unreadable: true`: this module only loads in the gateway, where the
 * reports migrations always create `report_versions` and `reports`, so a table that is not there was DROPPED —
 * and nothing here can say what the artifact is either way, so every caller refuses. The two halves are asked
 * in their OWN reads, so one table that is gone never hides what the other one still says.
 *
 * Never throws.
 *
 * @param {object} db a libsql-shaped client
 * @param {string} artifactId
 * @returns {Promise<{member: boolean, unreadable: boolean}>}
 */
async function reportArtifactMembership(db, artifactId) {
  const id = text(artifactId);
  const versions = await evidenceRead(db,
    "SELECT 1 AS n FROM report_versions WHERE artifact_id = ? LIMIT 1", [id]);
  const claims = versions.rows.length
    ? { rows: [] }
    : await evidenceRead(db, "SELECT 1 AS n FROM reports WHERE artifact_id = ? LIMIT 1", [id]);
  if (versions.error || claims.error) return { member: false, unreadable: true };
  return { member: versions.rows.length > 0 || claims.rows.length > 0, unreadable: false };
}

/**
 * THE STRICT PUBLISH EVIDENCE JUDGEMENT (#366): is this artifact's reports evidence DAMAGED, i.e. can nothing
 * say from seals that VERIFY that every version of it is one a release could cover?
 *
 * `report_versions`, `reports.artifact_id` and `report_state` (where a run's mail seal lives) are all rows in
 * bot-writable crow.db, so a contained bot can DELETE the row that makes an artifact a report's, or the seal
 * that says what a version drew. Neither may open the publish gate: an artifact whose evidence went missing is
 * the hard refusal (`private_layer_public_link`), never "nothing private is drawn". The judgements are the
 * ones the bot READ path already makes (`layer-privacy.js` `artifactPrivateLayerRefusal(…, {nonOwner: true})`),
 * asked of the same helpers (`sealOfVersion`, `drawnSetsOfRun`, `reportRowOf`):
 *
 *   1. no mapping row for it, but a report still claims the artifact (`reports.artifact_id`) or another
 *      version still carries a mapping row → damaged;
 *   2. a mapping row whose seal does not verify or does not NAME its version, whose report row is gone, or
 *      that carries no run id (a preview row included: no verified record names it, and a preview no record
 *      names counts as private) → damaged;
 *   3. a version (`n > 1`, `STRAY_VERSION_SQL`) with no mapping row → damaged — one a bot added, or one whose
 *      row a bot deleted, is a version no seal accounts for;
 *   4. a `report_versions` (or `reports`) read that fails for ANY reason — a MISSING table included → damaged.
 *      This module only loads in the gateway, where the reports migrations always create those tables, so a
 *      table that is not there was DROPPED (`DROP TABLE` is the same bot's to run against bot-writable
 *      crow.db) and the artifact it held the evidence for is withheld, never called ordinary (#366).
 *
 * THE HOST ANCHOR COMES FIRST (lane A, backlog 128). Every judgement above starts from rows a bot can
 * delete, so `servers/shared/report-anchor.js` is asked before any of them: `damaged` is the hard refusal
 * (an artifact the host record names a report's whose mapping rows — or ONE anchored version's row — are
 * gone, or an artifact the DB still calls a report's in a home whose record cannot be read); `ordinary` is
 * "nothing here to refuse" (the record is readable, holds no anchor for it and the DB shows no evidence);
 * and `report` / `unlisted` / `pre-era` run the judgements below, unchanged. That is what closes #366's
 * remaining gap: a bot dropping EVERY reports table AND the migration bookkeeping leaves an anchored
 * artifact damaged, not ordinary.
 *
 * A version whose VERIFIED record drew a private set that NO release can name is damaged too: a preview (it
 * never authorises anything) and a set with no readable receipt (nothing to pin). `artifactReleaseChoice`
 * would otherwise skip a preview run altogether (`artifactSealedRuns` only counts `refused`).
 *
 * Never throws.
 *
 * @param {object} db a libsql-shaped client
 * @param {{artifactId: string}} input
 * @returns {Promise<boolean>} true = refuse (the hard refusal), false = the ordinary judgement may go ahead
 */
async function publishEvidenceDamaged(db, { artifactId } = {}) {
  const id = text(artifactId);
  if (!id) return true;
  // THE HOST ANCHOR DECIDES FIRST (lane A): a listed artifact whose evidence is gone is DAMAGE, whatever
  // the rows say; an artifact the anchor (and the DB) call ordinary has nothing here to refuse.
  const anchor = await reportArtifactAnchor(db, id);
  if (anchor.decision === ANCHOR_DAMAGED) return true;
  if (anchor.decision === ANCHOR_ORDINARY) return false;
  let rows;
  try {
    ({ rows } = await db.execute({
      sql: `SELECT report_id, run_id, n, "trigger" FROM report_versions WHERE artifact_id = ?`, args: [id],
    }));
  } catch {
    // #366: this module only loads where the reports migrations always create these tables, so a
    // `report_versions` that is not there was DROPPED (crow.db is bot-writable) — damaged, never "this
    // instance has no reports half". A table that cannot be read says nothing either.
    return true;
  }
  // A report may still name this artifact as its own primary artifact (`reports.artifact_id`, the column a
  // go-live seal covers), or another version may still carry a mapping row: then the row that said whose this
  // version is was deleted, and this is not an ordinary artifact.
  if (!rows.length) {
    const membership = await reportArtifactMembership(db, id);
    return membership.unreadable || membership.member;
  }
  for (const row of rows) {
    const reportId = text(row.report_id);
    const runId = text(row.run_id);
    if (!reportId) return true;
    const found = await reportRowOf(db, reportId);
    if (found.refusal) return true;
    if (!runId) return true; // no verified record can name it (a preview row included)
    const { names } = await sealOfVersion(db, { reportId, runId, artifactId: id, n: row.n });
    if (!names) return true; // the seal is gone, or it names another version
    const drawn = await drawnSetsOfRun(db, { report: found.row, runId });
    if (!drawn.ok) return true;
    if (!drawn.sets.length) continue; // this version drew nothing private: it needs no release
    if (drawn.preview) return true; // a preview never authorises anything
    if (drawn.sets.some((set) => !set.digest)) return true; // nothing to pin: no release can name it
  }
  try {
    const { rows: strays } = await db.execute({ sql: STRAY_VERSION_SQL, args: [id] });
    return Number(strays[0]?.n) > 0;
  } catch {
    return true; // cannot prove every version has a mapping row
  }
}

/**
 * Does this artifact hold any version whose VERIFIED seal draws a private boundary set (with a receipt to
 * pin)? The panel asks this when an action names NO bot: a private layer with nobody to ask about may not go
 * ahead on a `created_by_bot` a bot could have written. Never throws.
 *
 * @param {object} db
 * @param {{artifactId: string}} input
 * @returns {Promise<boolean>}
 */
export async function artifactDrawsPrivateLayer(db, { artifactId } = {}) {
  try {
    const found = await artifactSealedRuns(db, { artifactId });
    return found.runs.length > 0 || found.unpinnable === true;
  } catch {
    return false;
  }
}

/**
 * Is this a choice a caller actually CHECKED — the object `artifactReleaseChoice` hands back, for the
 * destination the release is being written for? A choice with no digest, no `runs` list, or that names some
 * other destination cannot bind anything, so it is refused rather than guessed at.
 */
function isCheckedChoice(choice, destination) {
  if (choice == null || typeof choice !== "object" || Array.isArray(choice)) return false;
  if (typeof choice.digest !== "string" || !choice.digest) return false;
  if (!Array.isArray(choice.runs)) return false;
  if (!Array.isArray(choice.destinations) || !choice.destinations.includes(destination)) return false;
  return true;
}

/**
 * The set ids and digests ONE checked run carries, or null when the run is not a shape a release can name.
 * `runs` is what the owner was shown (`botReleaseChoiceDigest` covers exactly these fields), so a run that does
 * not parse here is a choice that cannot be honoured as it stands.
 */
function setsOfCheckedRun(run) {
  if (run == null || typeof run !== "object" || Array.isArray(run)) return null;
  if (!text(run.reportId)) return null;
  if (!releaseScope(run.recipeRev)) return null;
  const setDigests = sortedDigests(run.setDigests);
  if (!setDigests || !setDigests.length) return null;
  const setIds = sortedIds(run.setIds == null ? setDigests.map((entry) => entry.id) : run.setIds);
  if (!setIds.length || setIds.length !== setDigests.length) return null;
  const named = digestMap(setDigests);
  if (setIds.some((setId) => !named.has(setId))) return null;
  return { setIds, setDigests };
}

/**
 * WRITE THE OWNER'S YES FOR ONE ARTIFACT: a release for every run the owner was SHOWN, at that run's own
 * recipe revision, over exactly the private sets that run sealed — the sets the CHECKED choice carries, never
 * whatever a fresh derivation finds at write time. Owner only, and nothing is written for a
 * private-reports-only project.
 *
 * THE CHOICE IS REQUIRED, and it is the one the caller checked (`artifactReleaseChoice`'s answer, whose
 * `digest` the owner's re-post carried). A call without it throws: a writer that derives its own answer can
 * release a set nobody was asked about.
 *
 * ONE CRITICAL SECTION. Under the release ledger's own cross-process lock this re-derives the choice and
 * refuses `content_changed` (string 9, nothing written) when the re-derived tuple's digest differs from the
 * checked one — a new sealed version that draws another private set between the owner's answer and this write
 * is exactly that — and only then writes the checked choice's runs. Both halves matter: the re-derivation is
 * how a change is DETECTED, and writing from the checked choice is how a change that slips in afterwards can
 * cover nothing (a release names the digests the owner saw, so a set whose receipt moved is not covered).
 *
 * NOTHING IS TAKEN FROM A BOT-WRITABLE ROW: the runs were derived by `artifactSealedRuns`, where a run counts
 * only when its seal verifies and names the version and carries its own `boundarySets`. A caller with no
 * choice to check (`artifactReleaseChoice` answered `null` or `unreleasable`) has nothing to write here and
 * answers the go-live hard refusal itself (`private_layer_public_link`) — this function never invents one.
 *
 * @param {object} db
 * @param {{artifactId: string, destination: string, actor: object, choice: object, crowHome?: string}} input
 * @returns {Promise<number>} how many runs got a release (0 when every checked run was already covered)
 * @throws {Error} `owner_only` | `bad_input` | `private_only_project` | `content_changed`
 *   | `release_ledger_unusable` | `release_ledger_full`
 */
export async function writeReleaseForArtifact(db, {
  artifactId, destination, actor, choice, crowHome,
} = {}) {
  requireOwner(actor);
  const id = text(artifactId);
  if (!id) throw fail("bad_input", "artifactId");
  if (!isReleaseDestination(destination)) throw fail("bad_input", "destination");
  if (!isCheckedChoice(choice, destination)) throw fail("bad_input", "choice");
  // The digest covers the layers, the destination and every run; the union fields are the same sets, so a run
  // list that does not add up to the union the owner was shown is a choice this writer will not act on.
  const shownDigests = sortedDigests(choice.setDigests);
  const merged = new Map();
  for (const run of choice.runs) {
    const sets = setsOfCheckedRun(run);
    if (!sets) throw fail("bad_input", "runs");
    for (const entry of sets.setDigests) {
      if (merged.has(entry.id) && merged.get(entry.id) !== entry.digest) throw fail("bad_input", "runs");
      merged.set(entry.id, entry.digest);
    }
  }
  if (shownDigests) {
    const union = [...merged.entries()]
      .map(([setId, digest]) => ({ id: setId, digest }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (canonicalJson(union) !== canonicalJson(shownDigests)) throw fail("bad_input", "choice");
  }
  const home = homeOf({ crowHome });
  return withSecretsFileLock(ledgerPathOf(home), async () => {
    const fresh = await artifactReleaseChoice(db, { artifactId: id, destination, crowHome: home });
    if (!fresh || fresh.unreleasable || fresh.digest !== choice.digest) throw fail(CONTENT_CHANGED);
    // EVERY checked run is resolved before the first write: a choice that cannot be honoured as it stands
    // (a report that is gone) refuses with nothing written, never halfway through.
    const planned = [];
    for (const run of choice.runs) {
      const sets = setsOfCheckedRun(run);
      if (!sets) throw fail("bad_input", "runs");
      const found = await reportRowOf(db, run.reportId);
      if (found.refusal) throw fail(CONTENT_CHANGED);
      planned.push({ report: found.row, recipeRev: run.recipeRev, ...sets });
    }
    let written = 0;
    for (const run of planned) {
      const covered = await privateReleaseCovers(db, {
        report: run.report,
        destination,
        recipeRev: run.recipeRev,
        drawnSets: run.setDigests,
        crowHome: home,
      });
      if (covered) continue;
      await writeReleaseUnderLock(db, home, {
        report: run.report,
        destination,
        recipeRev: run.recipeRev,
        setIds: run.setIds,
        setDigests: run.setDigests,
        actor,
      });
      written += 1;
    }
    return written;
  });
}

/**
 * The digest that binds the owner's answer about ONE BOT to what the page showed: sha256 over the canonical
 * JSON of `{layers, destinations, runs}`, where `runs` names each verified run, its recipe revision and the
 * sorted set ids and digests the release will carry.
 */
export function botReleaseChoiceDigest(tuple) {
  return sha256Hex(canonicalJson({
    layers: tuple.layers,
    destinations: tuple.destinations,
    runs: (Array.isArray(tuple.runs) ? tuple.runs : []).map((run) => ({
      reportId: text(run.reportId),
      runId: text(run.runId),
      recipeRev: Number(run.recipeRev),
      setIds: sortedIds(run.setIds),
      setDigests: sortedDigests(run.setDigests) || [],
    })),
  }));
}

/**
 * WHAT THIS ARTIFACT'S VERSIONS STILL NEED to reach ONE destination (`bot:<id>` — the panel's three owner
 * gestures), taken from the same verified runs `writeReleaseForArtifact` writes: the private layers the runs
 * drew, each run's recipe revision and sets, and a digest over exactly that tuple. `null` when nothing is
 * needed (no verified run draws a private set, or every one of them is already covered for that
 * destination). A private-reports-only project throws its own code: there is no yes to give.
 *
 * `unreleasable` says a drawn private set has no receipt to pin, so no release can name it (nothing is
 * offered: the caller answers the go-live hard refusal).
 *
 * @param {object} db
 * @param {{artifactId: string, destination: string, crowHome?: string}} input
 * @returns {Promise<null|{layers: {id: string, title: string|null}[], destinations: string[],
 *   recipeRev: number|null, setIds: string[], setDigests: {id: string, digest: string}[], runs: object[],
 *   digest: string, unreleasable: boolean}>}
 * @throws {Error} `private_only_project`
 */
export async function artifactReleaseChoice(db, { artifactId, destination, crowHome } = {}) {
  if (!isReleaseDestination(destination)) return null;
  const found = await artifactSealedRuns(db, { artifactId });
  if (found.privateOnly) throw fail(PRIVATE_ONLY_PROJECT);
  if (found.unpinnable) {
    // Something private was drawn with no readable receipt: there is nothing to pin, so the owner cannot be
    // given a yes (the go-live hard refusal), and nothing is offered.
    return {
      layers: [], destinations: [destination], recipeRev: null, setIds: [], setDigests: [], runs: [],
      digest: "", unreleasable: true,
    };
  }
  const uncovered = [];
  for (const run of found.runs) {
    const covered = await privateReleaseCovers(db, {
      report: run.report,
      destination,
      recipeRev: run.recipeRev,
      drawnSets: run.setDigests,
      crowHome,
    });
    if (!covered) uncovered.push(run);
  }
  if (!uncovered.length) return null;
  const layers = [];
  const seen = new Set();
  for (const run of uncovered) {
    for (const layer of run.layers) {
      if (seen.has(layer.id)) continue;
      seen.add(layer.id);
      layers.push({ id: layer.id, title: layer.title });
    }
  }
  layers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const setIds = sortedIds(uncovered.flatMap((run) => run.setIds));
  const byId = new Map();
  for (const run of uncovered) {
    for (const entry of run.setDigests) byId.set(entry.id, entry.digest);
  }
  const setDigests = [...byId.entries()]
    .map(([id, digest]) => ({ id, digest }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const runs = uncovered.map((run) => ({
    reportId: run.reportId,
    runId: run.runId,
    recipeRev: run.recipeRev,
    setIds: run.setIds,
    setDigests: run.setDigests,
  }));
  const revisions = new Set(runs.map((run) => Number(run.recipeRev)));
  const tuple = {
    layers,
    destinations: [destination],
    recipeRev: revisions.size === 1 ? [...revisions][0] : null,
    setIds,
    setDigests,
    runs,
  };
  return { ...tuple, digest: botReleaseChoiceDigest(tuple), unreleasable: false };
}

/**
 * THE PUBLISH-TIME GATE for one artifact at one destination (#347 + #37): publishing a report's artifact at the
 * artifact public link takes what the artifact shows OUTSIDE Crow, so every sealed run that drew a private map
 * layer needs the owner's RELEASE for that destination first — exactly like a share link or a bot.
 *
 * One question, one answer:
 *   `null`                       nothing private is drawn by a verified seal, or the owner already released
 *                                every drawn set for this destination at its recipe revision (publish as today);
 *   `private_only_project`       the report's project is private-reports-only: nothing may leave Crow from it;
 *   `private_layer_public_link`  something private was drawn that no release can name (no readable receipt), the
 *                                artifact's reports evidence is DAMAGED (#366: a deleted mapping row, a deleted or
 *                                edited seal, a stray version — see `publishEvidenceDamaged`), or the judgement
 *                                cannot be made at all — go-live's hard refusal, nothing written;
 *   `private_layer_choice`       the owner has not answered yet, with the checked tuple (`choice`) the owner's
 *                                page shows and writes the release from.
 *
 * `artifactReleaseChoice` IS the "does this artifact draw a private layer" question (`artifactDrawsPrivateLayer`)
 * plus its answer: it derives the runs from seals that VERIFY and NAME their version, so no bot-writable row can
 * add or remove one. Nothing here writes anything.
 *
 * @param {object} db
 * @param {{artifactId: string, destination: string, crowHome?: string}} input
 * @returns {Promise<null|{refusal: string, choice?: object}>}
 */
export async function artifactPublishRefusal(db, { artifactId, destination, crowHome } = {}) {
  // A target with no release destination has nothing to ask: the caller's own target rule decides.
  if (!isReleaseDestination(destination)) return null;
  const id = text(artifactId);
  let choice;
  try {
    choice = await artifactReleaseChoice(db, { artifactId: id, destination, crowHome });
  } catch (e) {
    // A private-reports-only project answers its own code; anything else is a judgement this module could not
    // make, which is the hard refusal (nothing leaves Crow on an unanswered question).
    if (e && e.code === PRIVATE_ONLY_PROJECT) return { refusal: PRIVATE_ONLY_PROJECT };
    return { refusal: PRIVATE_LAYER_PUBLIC_LINK };
  }
  // #366: the publish destinations (`publish`, `blog`) are judged STRICTLY. `artifactReleaseChoice` can only
  // offer a release for runs a VERIFIED seal names, so a row or a seal a bot deleted simply disappears from it
  // (and `artifactSealedRuns` only counts `refused`): without this, deleting evidence would clear the gate.
  if (PUBLISH_GATE_DESTINATIONS.includes(destination) && await publishEvidenceDamaged(db, { artifactId: id })) {
    return { refusal: PRIVATE_LAYER_PUBLIC_LINK };
  }
  if (choice == null) return null;
  if (choice.unreleasable) return { refusal: PRIVATE_LAYER_PUBLIC_LINK };
  return { refusal: PRIVATE_LAYER_CHOICE, choice };
}

/**
 * MAY ONE VERSION OF AN ARTIFACT BE SHOWN at these destinations, TODAY? A published artifact shows exactly one
 * version to people who are not the owner, so that version has to be clear at every destination it is published
 * to — now, not when the publish was made: a release withdrawn afterwards makes the version unclear again.
 *
 * The judgement is the SAME one the publish gate and the owner's page use, so a publication can never show a
 * version the gate would refuse. Each `report_versions` row naming this version is a QUESTION (the table is
 * bot-writable), and the version counts only through a seal that VERIFIES and NAMES it (`sealOfVersion`).
 *
 *   not a report version at all (no mapping row)   → clear (an ordinary page, document or diagram)
 *   no mapping row, but the artifact is still a report's → NOT clear (#366: the row a bot deleted)
 *     (a report claims it through `reports.artifact_id`, or another version still has a mapping row)
 *   a mapping row, but no verifying seal names it  → NOT clear: nothing can say what it drew
 *   its seal names no private set                  → clear (exactly what `artifactReleaseChoice` skips too)
 *   a private set with no receipt to pin           → NOT clear (no release can ever name it)
 *   a private set not covered for a destination    → NOT clear
 *   a preview record that names a private set      → NOT clear (a preview never authorises anything)
 *   a version (n > 1) with no mapping row          → NOT clear (#366: a version no seal accounts for)
 *   a reports table that is missing or unreadable → NOT clear: this module only loads where the reports
 *     (`report_versions`, `reports`, `report_state`) migrations always created those tables, so a table that
 *     is gone was DROPPED (crow.db is bot-writable) — never "an ordinary artifact" (#366)
 *
 * NEVER FALLS BACK to an older version: a caller that finds the shown version unclear reports it WITHHELD
 * (`version: null`).
 *
 * @param {object} db
 * @param {{artifactId: string, n: *, destinations?: string[], crowHome?: string}} input
 * @returns {Promise<boolean>}
 */
export async function artifactVersionClear(db, { artifactId, n, destinations = [], crowHome } = {}) {
  const id = text(artifactId);
  const version = Number(n);
  if (!id || !Number.isSafeInteger(version) || version < 1) return false;
  const asked = (Array.isArray(destinations) ? destinations : []).filter(isReleaseDestination);
  if (!asked.length) return true; // nothing was asked about this version: nothing to withhold for
  // THE HOST ANCHOR DECIDES FIRST (lane A): damage withholds the version. POST-ERA a RECORD FAULT is
  // DAMAGED for EVERY artifact (a lost, unreadable, over-cap or bad-MAC record: publish, this publication
  // and the non-owner read all refuse), so a lost record file DOES take an ordinary page down here; the
  // OWNER's own read never asks the anchor (`layer-privacy.js` asks it for a non-owner only) and is
  // unchanged, and a pre-era home keeps the old rule (the record cannot be asked at all: `pre-era`).
  // `ordinary` is a readable record that names nothing: an ordinary page, clear.
  const anchor = await reportArtifactAnchor(db, id);
  if (anchor.decision === ANCHOR_DAMAGED) return false;
  if (anchor.decision === ANCHOR_ORDINARY) return true;
  let rows = [];
  try {
    ({ rows } = await db.execute({
      sql: "SELECT report_id, run_id FROM report_versions WHERE artifact_id = ? AND n = ?",
      args: [id, version],
    }));
  } catch {
    // #366: a MISSING `report_versions` table is not an ordinary version here. This module only loads where the
    // reports migrations always create it, so a table that is not there was DROPPED (crow.db is bot-writable),
    // and nothing here can say what the version drew: withhold it. An unreadable table is no different.
    return false;
  }
  // The mapping row a bot deleted must not clear the version: a report that still claims this artifact as its
  // own (`reports.artifact_id`, the column a go-live seal covers), or a mapping row another version still
  // carries, is enough to withhold it — the rule the bot read path follows (`layer-privacy.js`
  // `artifactPrivateLayerRefusal`).
  const membership = await reportArtifactMembership(db, id);
  if (membership.unreadable) return false; // a reports half that cannot be read is not "ordinary"
  if (!rows.length) return !membership.member;
  for (const row of rows) {
    const reportId = text(row.report_id);
    const runId = text(row.run_id);
    if (!reportId || !runId) return false;
    const found = await reportRowOf(db, reportId);
    if (found.refusal) return false;
    if (await reportIsPrivate(db, found.row)) return false;
    const { names } = await sealOfVersion(db, { reportId, runId, artifactId: id, n: version });
    if (!names) return false;
    const drawn = await drawnSetsOfRun(db, { report: found.row, runId });
    if (!drawn.ok) return false;
    if (!drawn.sets.length) continue;
    if (drawn.preview) return false;
    if (drawn.sets.some((set) => !set.digest)) return false;
    const revision = await runRevisionOf(db, { reportId, runId });
    if (!revision.ok) return false;
    for (const destination of asked) {
      const covered = await privateReleaseCovers(db, {
        report: found.row, destination, recipeRev: revision.recipeRev, drawnSets: drawn.sets, crowHome,
      });
      if (!covered) return false;
    }
  }
  // Every version (n > 1) of this artifact must carry a mapping row: one a bot added, or one whose row a bot
  // deleted, is a version no seal accounts for, and no version of such an artifact may be shown publicly.
  try {
    const { rows: strays } = await db.execute({ sql: STRAY_VERSION_SQL, args: [id] });
    if (Number(strays[0]?.n) > 0) return false;
  } catch {
    return false; // cannot prove every version has a mapping row
  }
  return true;
}

// The host half of the seam `layer-privacy.js` reads (`servers/shared/private-release-seam.js`): coverage is
// asked from a module that may not hold this key, and the ask/notice is recorded by the key-free notices
// module. Installing on IMPORT is what makes a gateway that loaded this module answer; a bot's stdio child
// never loads it, so nothing is installed there and every judgement stays closed.
installPrivateReleaseImpl({
  covers: (db, input) => privateReleaseCovers(db, input),
  note: (input) => notePrivateLayerAsk(input),
  publishRefusal: (db, input) => artifactPublishRefusal(db, input),
  versionClear: (db, input) => artifactVersionClear(db, input),
});

export default privateReleaseCovers;