/**
 * The run's mail seal: what a run said, and which of its waiting rows the owner asked to send, under a
 * key no bot holds.
 *
 * WHY. A resend (`delivery.js` `deliverPending`), the send door, a public link's mint and the public
 * page (`links.js`) all used to read a run's facts from crow.db rows: the document
 * from `artifact_versions.source_json` / `files_json`, the clickable links from
 * `report_versions.allowed_links_json`, the subject from `reports.title`, the requester from
 * `report_runs`, the delivery mode from `reports`. A contained bot has crow.db read-write, so without a
 * seal it could rewrite any of those. The recipient and live seals (`seal.js`) say WHO may be mailed and
 * WHAT the report was approved to do; this seal says WHAT THIS RUN SAID.
 *
 * THE MECHANISM. Right before its own delivery, the run engine (`run.js`, gateway process only) signs one
 * record per run with a keyed MAC under `<CROW_HOME>/secrets/token-hmac.key`, family `report:mail`
 * (`servers/shared/token-mac.js` `macToken`): an `h1.` value over the canonical JSON of the report id,
 * the run id, the run's trigger and requester, the title the run started with, the delivery mode and
 * default comment tier of the VERIFIED live set it ran under, its final status, error text and late
 * flag, the boundary sets it DREW (`boundarySets`, below), the artifact version it wrote (`artifactId`, `n`),
 * and the sha256 of that version's markdown, of
 * its exact `files_json` manifest text as the store INSERTED it (handed back by the write itself, never
 * read back from the row; the blob keys are content hashes, so the manifest pins the bytes the public
 * page serves), of its exact `allowed_links_json` text, and (when the run recorded any) of the canonical
 * JSON of its per-item anchors (`item-anchors.js` `readItemAnchors`, the same re-check the reader does).
 * The record also carries the RECIPE REVISION the run EXECUTED (`recipeRev`), because that revision is what
 * a private map layer's release is scoped to and `report_runs.recipe_rev` is bot-writable: a bot that
 * rewrote that row could otherwise carry an owner's release across a recipe change. It is OPTIONAL in the
 * same way as the keys below — written only for a real revision — so every earlier record still verifies.
 * The anchors digest is OPTIONAL: a record sealed before it existed carries no `anchorsSha256`, verifies
 * exactly as it always did and mails with no item list. The record lives in `report_state`
 * under the RESERVED prefix `mail_seal:` (`artifact-bridge.js` `RESERVED_STATE_PREFIXES`, so no recipe
 * block may write it; a direct SQL writer can, but cannot make a MAC verify). The report id and run id
 * are inside the MAC, so a record copied to another run or report never verifies.
 *
 * WHAT A READER USES. `verifyRunMail` answers the SEALED title, mode, tier, status, error text and late
 * flag, whether the run drew a private boundary layer (`privateLayers`), which boundary sets it drew
 * (`boundarySets`), which recipe revision it executed (`recipeRev`), and the document, links and
 * per-item anchors read from the sealed version only after every
 * digest matches. A
 * version row a bot added for the run is never read: the sealed `(artifactId, n)` is. `readSealedRun`
 * is the MAC-only read the send door takes the requester from. Any mismatch, a missing record (a run from
 * before this seal existed), an older record version or a key that cannot be loaded is a refusal.
 *
 * THE OWNER'S TAP. "Send to the rest" (`send-log.js` `createSendToRest`, owner-only) records the rows it
 * wrote in a second keyed record per run (`send_rest:<runId>`, family `report:rest`), each bound to the
 * row's id, recipient and attempt. A resend sends a `pending` row only when an unconsumed entry names it
 * exactly, and consumes that entry first (see THE TAP RECORD below), so a row a bot inserted, changed or
 * re-inserted under a tapped id is never sent.
 *
 * HOST-ONLY. This module holds the MAC key through token-mac; no bot-reachable file may import it
 * (`tests/bot-seed-import-guard.test.js`). A bot-reachable reader that must verify a seal anyway
 * (`reports/layer-privacy.js`) reaches `readSealedRun` through the import-free seam
 * `servers/shared/reports-seal-seam.js`, which this module installs when it is imported.
 */
import { createHash } from "node:crypto";
import { macToken, verifyMacValue } from "../../shared/token-mac.js";
import { ensureReportLinkKey } from "./link-token.js";
import { readItemAnchors } from "./item-anchors.js";
import { canonicalJson } from "./recipe-hash.js";
import { generationAccepted, planGeneration, settleGeneration } from "../../shared/report-tap-generations.js";
import { installReportsSealImpl } from "../../shared/reports-seal-seam.js";

/** The token-mac family (MAC domain) of a run's mail seal. */
export const REPORT_MAIL_FAMILY = "report:mail";

/** The token-mac family of the owner's "Send to the rest" tap record. */
export const REPORT_REST_FAMILY = "report:rest";

/** The reserved `report_state` key prefix a run's mail seal lives under. */
export const MAIL_SEAL_PREFIX = "mail_seal:";

/** The reserved `report_state` key prefix the owner's tap record lives under. */
export const SEND_REST_PREFIX = "send_rest:";

/**
 * The record's own version, inside the MAC. 2 added the live set's mode and tier and the manifest
 * digest; a version 1 record (written before those) is refused, so such a run is re-run, never guessed.
 */
export const MAIL_SEAL_VERSION = 2;

/** The fixed reason a resend row is settled with when the seal does not verify. */
export const MAIL_SEAL_REFUSED = "content_unverified";

/** The fixed reason a `pending` row no owner tap wrote is settled with. */
export const NOT_REQUESTED = "not_requested";

/** The most row ids one run's tap record carries (one per recipient per tap; far above any real list). */
const MAX_TAPPED_ROWS = 5000;

/** The `report_state` key one run's seal lives under. */
export function mailSealKey(runId) {
  return MAIL_SEAL_PREFIX + String(runId);
}

/** The `report_state` key one run's tap record lives under. */
export function sendRestKey(runId) {
  return SEND_REST_PREFIX + String(runId);
}

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value), "utf8").digest("hex");
}

const digestOrNull = (value) => (typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null);

/**
 * The recipe revision ONE record carries: a plain positive safe integer, or null for anything else (a string, a
 * float, `null`, `true`, a negative number). The STRICT reading is deliberate on both sides: a sealed revision is
 * a number this module wrote, so a stored value of any other shape must not canonicalise into the same signed
 * text (a record retyped to `"2"` or `2.0` is not the record that was sealed).
 */
function recipeRevOf(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * The boundary sets a run drew, canonicalised: unique, sorted, non-empty strings. Sorting and deduplicating
 * HERE (never at the caller) is what makes the sealed list a stable fact: two runs that drew the same sets
 * in another order seal the same text.
 */
function boundarySetsOf(value) {
  const ids = new Set();
  for (const entry of Array.isArray(value) ? value : []) {
    if (typeof entry === "string" && entry) ids.add(entry);
  }
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The version ONE record names. A caller sealing a NEW record names none, and the current version is used. A
 * STORED record's own `v` is carried through into the signed text, so a rewritten version can never verify:
 * the MAC was computed over the version this module wrote, and `v` is part of the canonical JSON it covers.
 * It is carried through VERBATIM, so a re-typed value (the string "2") is a different record too.
 */
function sealVersionOf(input) {
  if (input == null || input.v === undefined) return MAIL_SEAL_VERSION;
  // The stored value VERBATIM (never re-typed): a record whose `v` is the string "2" is not the record this
  // module wrote, and it must not canonicalise into the same signed text.
  return input.v;
}

/** The sealed fields, in one shape, from whatever the caller handed in. */
function fieldsOf(input, { stored = false } = {}) {
  const n = Number(input.n);
  const hasVersion = Number.isInteger(n) && n > 0 && text(input.artifactId) !== "";
  const fields = {
    v: stored ? sealVersionOf(input) : MAIL_SEAL_VERSION,
    reportId: text(input.reportId),
    runId: text(input.runId),
    trigger: text(input.trigger),
    requestedBy: text(input.requestedBy),
    title: text(input.title),
    projectId: input.projectId == null || input.projectId === "" ? null : text(input.projectId),
    deliveryMode: text(input.deliveryMode),
    commentTierDefault: text(input.commentTierDefault),
    status: text(input.status),
    errorText: text(input.errorText),
    late: input.late === true || Number(input.late) === 1 ? 1 : 0,
    artifactId: hasVersion ? text(input.artifactId) : null,
    n: hasVersion ? n : null,
    docSha256: digestOrNull(input.docSha256),
    filesSha256: digestOrNull(input.filesSha256),
    linksSha256: digestOrNull(input.linksSha256),
  };
  // `anchorsSha256` is OPTIONAL, and its PRESENCE is part of what the MAC covers: a record sealed before
  // item anchors existed has no such key at all, so the key is written only when there is a digest (never
  // as `null`, which would change the canonical text every earlier record's MAC was computed over).
  const anchors = digestOrNull(input.anchorsSha256);
  if (anchors != null) fields.anchorsSha256 = anchors;
  // `privateLayers` is OPTIONAL in the same way, and for the same reason: a run that drew a PRIVATE boundary
  // layer (`blocks/present/layered-map.js`, `reports/private-layers.js`) says so, and no public `/r/<token>`
  // is ever minted for it (`links.js`). The key is written ONLY when true, so every record sealed before it
  // existed — and every ordinary run since — canonicalises byte for byte as it always did and its MAC still
  // verifies. A stored `false` is dropped here, so a record that carries one does not verify at all.
  if (input.privateLayers === true || Number(input.privateLayers) === 1) fields.privateLayers = true;
  // `recipeRev` is OPTIONAL in the same way, and is the REVISION THIS RUN EXECUTED (`run.js` passes its own local
  // `recipeRev`, never a re-read of the run row): `report_runs.recipe_rev` and the recipe rows are bot-writable,
  // and a private map layer's release is scoped to a revision (`reports/private-release.js`), so a bot could
  // otherwise repoint a run at another revision of a report the owner already released. Written ONLY for a real
  // revision (a plain positive safe integer, never `null`), so a record sealed before the key existed — and one
  // from a caller that names no revision — canonicalises byte for byte as it always did and its MAC still
  // verifies. A stored value that is not such an integer (a string, a float, `null`, `true`) is dropped here,
  // so a record carrying one does not verify at all.
  const recipeRev = recipeRevOf(input.recipeRev);
  if (recipeRev != null) fields.recipeRev = recipeRev;
  // `boundarySets` is OPTIONAL in exactly the same way, and for the same reason: a run that drew ANY
  // boundary set (`blocks/present/layered-map.js`, `blocks/present/choropleth.js`) seals the ids it drew, so
  // a surface that reads its artifact long after the run re-judges THOSE sets instead of trusting the
  // bot-writable recipe rows. Written ONLY when the list is not empty, so every record sealed before the key
  // existed — and every run that draws no map at all — canonicalises byte for byte as it always did and its
  // MAC still verifies. A stored empty list is dropped here, so a record carrying one does not verify.
  const boundarySets = boundarySetsOf(input.boundarySets);
  if (boundarySets.length) fields.boundarySets = boundarySets;
  return fields;
}

/**
 * The canonical JSON of a run's per-item anchors, re-checked (`readItemAnchors`) as both the sealer and
 * the reader do: the digest on both sides covers exactly the entries a tier `c` mail could link.
 */
function anchorsTextOf(list) {
  return canonicalJson(readItemAnchors(list));
}

async function upsertState(db, reportId, key, value, at) {
  await db.execute({
    sql: `INSERT INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(report_id, key) DO UPDATE SET value_json = excluded.value_json,
            updated_at = excluded.updated_at`,
    args: [reportId, key, canonicalJson(value), at],
  });
}

async function readState(db, reportId, key) {
  const { rows } = await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [text(reportId), key],
  });
  if (!rows[0]) return null;
  const parsed = JSON.parse(text(rows[0].value_json));
  return parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

const clockOf = (now) => (Number.isFinite(Number(now)) ? Number(now) : Date.now());

/**
 * Sign and store one run's mail seal. Never throws: a seal that cannot be made (a lost key, a write the
 * database refused) leaves the run unsealed, which means the send door, a resend and its public links
 * refuse it.
 *
 * `markdown`, `filesJson`, `allowedLinksJson` and `itemAnchors` are exactly what the bridge wrote for
 * this run's version. A version given without them is sealed with null digests, which every reader
 * refuses. `itemAnchors` is the run's own list, re-checked here the way the reader will re-check it; given
 * no list at all (a caller from before anchors were sealed), the record carries no anchors digest and a
 * resend lists no items. `privateLayers` is the run's own answer that it drew a private boundary layer: the
 * key is stored only when it is true, so every earlier record verifies exactly as it did. `boundarySets` is
 * the same kind of key: the sorted, unique ids of every boundary set the run drew, stored only when the list
 * is not empty. `recipeRev` is the revision this run EXECUTED (`run.js`'s own local value — the preview's
 * recorded revision, or the verified live set's `rev`): a real revision is sealed, and a caller that names none
 * seals a record that says nothing about it (which `private-release.js` treats as "ask the owner again").
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, trigger: string, requestedBy: string, title: string,
 *   recipeRev?: number|null,
 *   deliveryMode?: string, commentTierDefault?: string, status: string, errorText?: string|null,
 *   late?: number|boolean, artifactId?: string|null, n?: number|null, markdown?: string|null,
 *   filesJson?: string|null, allowedLinksJson?: string|null, itemAnchors?: object[]|null,
 *   privateLayers?: boolean, boundarySets?: string[]|null, now?: number}} input
 * @returns {Promise<boolean>} whether a seal was stored
 */
export async function sealRunMail(db, input = {}) {
  try {
    const fields = fieldsOf({
      ...input,
      docSha256: typeof input.markdown === "string" ? sha256Hex(input.markdown) : null,
      filesSha256: typeof input.filesJson === "string" ? sha256Hex(input.filesJson) : null,
      linksSha256: typeof input.allowedLinksJson === "string" ? sha256Hex(input.allowedLinksJson) : null,
      anchorsSha256: Array.isArray(input.itemAnchors) ? sha256Hex(anchorsTextOf(input.itemAnchors)) : null,
    });
    if (!fields.reportId || !fields.runId) return false;
    await ensureReportLinkKey(db);
    const mac = macToken(REPORT_MAIL_FAMILY, canonicalJson(fields));
    await upsertState(db, fields.reportId, mailSealKey(fields.runId), { ...fields, mac }, clockOf(input.now));
    return true;
  } catch {
    return false;
  }
}

/**
 * The run's sealed record, its MAC verified, WITHOUT reading the version it names: what the send door
 * takes a run's trigger, requester, mode and title from. Never throws.
 *
 * @returns {Promise<{ok: true, fields: object} | {ok: false, reason: string}>}
 */
export async function readSealedRun(db, { reportId, runId } = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  try {
    const record = await readState(db, reportId, mailSealKey(runId));
    // A record that is NOT THERE is `unsealed` (a preview run from before a preview's seal carried its
    // version, and a run from before the seal existed, have nothing to say). A record that IS there in ANY
    // OTHER SHAPE is tampering, never "no seal": `fieldsOf` keeps `v`, so a rewritten version changes the
    // signed text and the MAC check below refuses it exactly as an edited title would. Nothing here trusts
    // the stored `v` before that.
    if (!record) return refuse("unsealed");
    const fields = fieldsOf(record, { stored: true });
    // The ids the caller asked about are what is checked, never the ones the record names.
    if (fields.reportId !== text(reportId) || fields.runId !== text(runId)) return refuse("seal_mismatch");
    const verdict = verifyMacValue(REPORT_MAIL_FAMILY, canonicalJson(fields), record.mac);
    if (!verdict.ok) return refuse("seal_mismatch");
    // The record's own VERSION, after the MAC (round 3, item 5): `fieldsOf` carries a stored `v` through
    // verbatim, so a record an older (or a future) writer signed under ANOTHER version still verifies its own
    // MAC. Only THIS version's shape is read, so a version bump fails closed on every old record instead of
    // being taken at its word.
    if (fields.v !== MAIL_SEAL_VERSION) return refuse("seal_mismatch");
    // A version and its digests come together or not at all.
    const digests = [fields.docSha256, fields.filesSha256, fields.linksSha256];
    if (fields.n == null && digests.some((d) => d != null)) return refuse("seal_mismatch");
    if (fields.n != null && digests.some((d) => d == null)) return refuse("version_unsealed");
    return { ok: true, fields };
  } catch {
    return refuse("unreadable");
  }
}

/**
 * The verified content one run may be resent (or shown) with, or a refusal.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, run?: object, matchRun?: boolean}} input `run` is the run row
 *   as `getRun` maps it (or the run's in-memory object): its trigger and requester must still say what
 *   was sealed. `matchRun: false` skips that comparison for a caller whose question is only WHICH
 *   version the run sealed (a link mint): the MAC already binds the requester to the record.
 * @returns {Promise<{ok: true, title: string, deliveryMode: string, commentTierDefault: string,
 *   status: string, errorText: string, late: number, trigger: string, requestedBy: string,
 *   artifactId: string|null, pinned: number|null, document: {markdown: string}|null,
 *   allowedLinks: string[], itemAnchors: {anchor: string, label: string}[]}
 *   | {ok: false, reason: string}>}
 */
export async function verifyRunMail(db, { reportId, runId, run, matchRun = true } = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  const sealed = await readSealedRun(db, { reportId, runId });
  if (!sealed.ok) return sealed;
  const { fields } = sealed;
  try {
    // The run row the send door reads must still say what was sealed: who asked and why.
    const trigger = text(run == null ? "" : run.trigger);
    const requestedBy = text(run == null ? "" : (run.requestedBy ?? run.requested_by));
    if (matchRun !== false && (trigger !== fields.trigger || requestedBy !== fields.requestedBy)) {
      return refuse("run_changed");
    }

    let document = null;
    let allowedLinks = [];
    let verifiedFiles = null;
    // Only a version can carry item anchors: a run with none lists no items.
    let itemAnchors = [];
    if (fields.n != null) {
      const mapped = (await db.execute({
        sql: `SELECT allowed_links_json FROM report_versions
               WHERE artifact_id = ? AND n = ? AND report_id = ? AND "trigger" <> 'preview'`,
        args: [fields.artifactId, fields.n, fields.reportId],
      })).rows[0];
      if (!mapped) return refuse("version_changed");
      const linksText = text(mapped.allowed_links_json);
      if (sha256Hex(linksText) !== fields.linksSha256) return refuse("links_changed");
      const parsedLinks = JSON.parse(linksText || "[]");
      if (!Array.isArray(parsedLinks)) return refuse("links_changed");
      allowedLinks = parsedLinks.filter((url) => typeof url === "string");
      const stored = (await db.execute({
        sql: "SELECT source_json, files_json FROM artifact_versions WHERE artifact_id = ? AND n = ?",
        args: [fields.artifactId, fields.n],
      })).rows[0];
      if (!stored) return refuse("version_changed");
      const filesJson = text(stored.files_json);
      if (sha256Hex(filesJson) !== fields.filesSha256) return refuse("files_changed");
      const source = JSON.parse(text(stored.source_json) || "null");
      const markdown = source != null && typeof source === "object" && typeof source.markdown === "string"
        ? source.markdown
        : null;
      if (markdown == null || sha256Hex(markdown) !== fields.docSha256) return refuse("document_changed");
      // THE PER-ITEM ANCHORS, from the SAME `source_json` read the markdown came from: a tier `c` mail
      // links `<run page>#item-…` per item, so anchors a bot rewrote after the seal would change what the
      // mail shows. A record WITH the digest refuses on any mismatch (the document changed); a record
      // WITHOUT one (sealed before anchors were sealed) lists no items and still sends.
      const anchors = readItemAnchors(source.itemAnchors);
      if (fields.anchorsSha256 != null) {
        if (sha256Hex(anchorsTextOf(anchors)) !== fields.anchorsSha256) return refuse("document_changed");
        itemAnchors = anchors;
      }
      document = { markdown };
      verifiedFiles = filesJson;
    }
    return {
      ok: true,
      title: fields.title,
      projectId: fields.projectId,
      deliveryMode: fields.deliveryMode,
      commentTierDefault: fields.commentTierDefault,
      status: fields.status,
      errorText: fields.errorText,
      late: fields.late,
      trigger: fields.trigger,
      requestedBy: fields.requestedBy,
      artifactId: fields.artifactId,
      pinned: fields.n,
      document,
      allowedLinks,
      itemAnchors,
      // The exact manifest text whose digest matched: a reader renders from THIS, never a re-read.
      filesJson: verifiedFiles,
      // Did this run draw a private boundary layer? A record sealed before the field existed carries none
      // and verifies exactly as it always did, which is `false`: an ENTRY that says yes always says so under
      // the MAC, so a bot cannot add or clear it.
      privateLayers: fields.privateLayers === true,
      // WHICH boundary sets this run drew, under the same MAC (`[]` for a record sealed before the key
      // existed and for a run that drew no map at all; those are re-judged from their recipe rows).
      boundarySets: boundarySetsOf(fields.boundarySets),
    };
  } catch {
    return refuse("unreadable");
  }
}

/**
 * Does this run's seal say it drew a private boundary layer? The public door's own check (`public-door.js`),
 * so the door holds even if a caller's resolver is not this module's. Never throws: a seal that is missing,
 * does not verify or cannot be read answers `false`, and every reader that acts on a link refuses such a run
 * already.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string}} input
 * @returns {Promise<boolean>}
 */
export async function runHasPrivateLayers(db, { reportId, runId } = {}) {
  try {
    const sealed = await readSealedRun(db, { reportId, runId });
    return sealed.ok === true && sealed.fields.privateLayers === true;
  } catch {
    return false;
  }
}

/**
 * The mail-seal verifier, installed for every other module that has to verify a seal but may not load this
 * one (`servers/shared/reports-seal-seam.js`): `reports/layer-privacy.js` sits on the artifacts bundle's load
 * path, so it asks through the seam rather than importing the MAC key.
 */
installReportsSealImpl({ readSealedRun });

/* ------------------------------------------------------------------ the owner's tap */

/**
 * THE TAP RECORD (`send_rest:<runId>`, family `report:rest`): one entry per `report_sends` row an owner
 * "Send to the rest" tap wrote, BOUND to that row's id, `recipient_id` and `attempt`, with a `consumed`
 * flag a resend sets (under the MAC) before it acts on the row. So a bot cannot get a row sent by
 * inserting one (no entry), by changing a tapped row's recipient or attempt (the entry says otherwise),
 * or by re-inserting a row it deleted under a tapped id (the entry is consumed).
 *
 * ROLLBACK: the record carries a GENERATION inside its MAC, counted outside crow.db in
 * `<CROW_HOME>/secrets/report-tap-generations.json` (`servers/shared/report-tap-generations.js`). Every
 * write plans the next generation in that file first, writes the record under a compare-and-swap on its
 * stored text, then settles the file; a record whose generation is not the accepted one (a saved older
 * record put back after a consume) is refused. Writes are serialized in this process (`tapLock`), and the
 * CAS keeps a write from landing over a record it did not read. Record version 1 (bare ids) and 2 (no
 * generation) are not accepted: their rows are refused, and the owner taps again.
 */
const TAP_RECORD_VERSION = 3;
const TAP_CAS_TRIES = 8;

let tapChain = Promise.resolve();
/** One tap-record write at a time in this process. */
function tapLock(fn) {
  const run = tapChain.then(fn, fn);
  tapChain = run.then(() => undefined, () => undefined);
  return run;
}

function entryOf(raw) {
  if (raw == null || typeof raw !== "object") return null;
  const id = text(raw.id);
  const recipientId = text(raw.recipientId);
  const attempt = Number(raw.attempt);
  if (!id || !recipientId || !Number.isInteger(attempt) || attempt < 1) return null;
  return { id, recipientId, attempt, consumed: raw.consumed === 1 || raw.consumed === true ? 1 : 0 };
}

function tapFields(reportId, runId, gen, entries) {
  const byId = new Map();
  for (const raw of entries) {
    const entry = entryOf(raw);
    if (!entry) continue;
    const prior = byId.get(entry.id);
    // An id is never reused for another recipient or attempt, and a consumed mark never comes off.
    if (prior && (prior.recipientId !== entry.recipientId || prior.attempt !== entry.attempt)) continue;
    byId.set(entry.id, { ...entry, consumed: prior && prior.consumed ? 1 : entry.consumed });
  }
  const list = [...byId.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return {
    v: TAP_RECORD_VERSION, reportId: text(reportId), runId: text(runId), gen: Number(gen),
    entries: list.slice(-MAX_TAPPED_ROWS),
  };
}

/** The verified tap record's entries and the exact stored text (the CAS token), or empty. */
async function readTapRecord(db, reportId, runId, genOpts) {
  const { rows } = await db.execute({
    sql: "SELECT value_json FROM report_state WHERE report_id = ? AND key = ?",
    args: [text(reportId), sendRestKey(runId)],
  });
  if (!rows[0]) return { entries: new Map(), stored: null };
  const stored = text(rows[0].value_json);
  const none = { entries: new Map(), stored };
  const record = JSON.parse(stored);
  if (record == null || typeof record !== "object" || record.v !== TAP_RECORD_VERSION || !Array.isArray(record.entries)) {
    return none;
  }
  const fields = tapFields(reportId, runId, record.gen, record.entries);
  if (record.reportId !== fields.reportId || record.runId !== fields.runId) return none;
  if (fields.entries.length !== record.entries.length) return none;
  if (!verifyMacValue(REPORT_REST_FAMILY, canonicalJson(fields), record.mac).ok) return none;
  // The generation must be the one the owner-side file accepted: an older signed record is a rollback.
  if (!generationAccepted(`${fields.reportId}:${fields.runId}`, fields.gen, genOpts)) return none;
  return { entries: new Map(fields.entries.map((e) => [e.id, e])), stored };
}

/**
 * The owner's tapped entries for one run, verified, keyed by row id (`{id, recipientId, attempt,
 * consumed}`), or an empty map (no record, one that does not verify or is behind its generation, a key
 * that cannot be loaded). Never throws.
 *
 * @returns {Promise<Map<string, {id: string, recipientId: string, attempt: number, consumed: number}>>}
 */
export async function tappedRowIds(db, { reportId, runId, genOpts } = {}) {
  try {
    return (await readTapRecord(db, reportId, runId, genOpts)).entries;
  } catch {
    return new Map();
  }
}

/** Is this `pending` row exactly the one a tap entry names, and not consumed? */
export function tapEntryMatches(entry, row) {
  if (!entry || entry.consumed) return false;
  return text(row?.recipient_id ?? row?.recipientId) === entry.recipientId && Number(row?.attempt) === entry.attempt;
}

/**
 * Change the run's tap record: `mutate(entries)` gets the verified entries (an unverifiable record counts
 * as none) and returns the entries to store, or throws to abandon. Serialized in this process, written
 * at a freshly planned generation under a compare-and-swap. Throws on a key, file or write problem, or
 * when the CAS keeps losing.
 */
function updateTapRecord(db, { reportId, runId, now, genOpts }, mutate) {
  return tapLock(async () => {
    if (!text(reportId) || !text(runId)) throw new Error("bad_input");
    await ensureReportLinkKey(db);
    for (let i = 0; i < TAP_CAS_TRIES; i += 1) {
      const { entries, stored } = await readTapRecord(db, reportId, runId, genOpts);
      const nextEntries = mutate([...entries.values()]);
      const genKey = `${text(reportId)}:${text(runId)}`;
      const gen = await planGeneration(genKey, genOpts);
      let landed = false;
      try {
        const fields = tapFields(reportId, runId, gen, nextEntries);
        const mac = macToken(REPORT_REST_FAMILY, canonicalJson(fields));
        const value = canonicalJson({ ...fields, mac });
        const at = clockOf(now);
        const result = stored == null
          ? await db.execute({
            sql: `INSERT OR IGNORE INTO report_state (report_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)`,
            args: [fields.reportId, sendRestKey(fields.runId), value, at],
          })
          : await db.execute({
            sql: `UPDATE report_state SET value_json = ?, updated_at = ?
                   WHERE report_id = ? AND key = ? AND value_json = ?`,
            args: [value, at, fields.reportId, sendRestKey(fields.runId), stored],
          });
        landed = Number(result?.rowsAffected ?? 0) === 1;
      } finally {
        await settleGeneration(genKey, gen, landed, genOpts);
      }
      if (landed) return;
    }
    throw new Error("tap_record_busy");
  });
}

/**
 * Add the rows one owner tap wrote to the run's tap record. Called only from the owner's own path
 * (`createSendToRest`). Throws on a key or write problem, so the tap can say it did not land.
 *
 * @param {object} db
 * @param {{reportId: string, runId: string, rows: {id: string, recipientId: string, attempt: number}[],
 *   now?: number}} input
 */
export async function recordSendToRest(db, { reportId, runId, rows = [], now, genOpts } = {}) {
  const added = rows.map((r) => ({ id: text(r.id), recipientId: text(r.recipientId), attempt: Number(r.attempt), consumed: 0 }));
  await updateTapRecord(db, { reportId, runId, now, genOpts }, (entries) => [...entries, ...added]);
}

/**
 * Mark one tapped row consumed, under the MAC, BEFORE a resend acts on it: a row a bot later re-inserts
 * under this id is refused. Succeeds only for an entry that is there and not yet consumed in the record
 * as it stands NOW, so of two concurrent passes exactly one acts on the row. Answers false (and the row
 * must not be sent) otherwise. Never throws.
 */
export async function consumeTapEntry(db, { reportId, runId, rowId, now, genOpts } = {}) {
  return (await consumeTapEntryDetailed(db, { reportId, runId, rowId, now, genOpts })).ok;
}

/**
 * The same, saying why it did not: `{ok: true}`, `{ok: false, fault: false}` for an entry that is missing
 * or already used (a refusal), or `{ok: false, fault: true}` when the record could not be written (the
 * caller backs off before trying again). Never throws.
 */
export async function consumeTapEntryDetailed(db, { reportId, runId, rowId, now, genOpts } = {}) {
  const id = text(rowId);
  try {
    await updateTapRecord(db, { reportId, runId, now, genOpts }, (entries) => {
      const entry = entries.find((e) => e.id === id);
      if (!entry || entry.consumed) throw Object.assign(new Error("not_consumable"), { refusal: true });
      return entries.map((e) => (e.id === id ? { ...e, consumed: 1 } : e));
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, fault: !(err && err.refusal === true) };
  }
}

/* ------------------------------------------------------------------ the link token's binding */

/** The token-mac family of a public link token's binding. */
export const REPORT_LINK_BIND_FAMILY = "report:linkbind";

/** The reserved `report_state` key prefix a link token's binding lives under. */
export const LINK_BIND_PREFIX = "link_bind:";

function bindingFields(input) {
  return {
    v: 1,
    tokenId: text(input.tokenId),
    reportId: text(input.reportId),
    recipientId: text(input.recipientId),
    runId: text(input.runId),
    sendId: text(input.sendId),
    artifactId: text(input.artifactId),
    versionN: Number(input.versionN),
    scope: text(input.scope),
    approvalNonce: text(input.approvalNonce),
  };
}

/**
 * Sign one public link token's whole binding at mint: which report, recipient, run, send and version it
 * opens, its stored scope and the approval it was minted under. Throws on a key or write problem (the
 * caller then revokes the token).
 */
export async function sealLinkBinding(db, input, { now } = {}) {
  const fields = bindingFields(input);
  if (!fields.tokenId || !fields.reportId) throw new Error("bad_input");
  await ensureReportLinkKey(db);
  const mac = macToken(REPORT_LINK_BIND_FAMILY, canonicalJson(fields));
  await upsertState(db, fields.reportId, LINK_BIND_PREFIX + fields.tokenId, { ...fields, mac }, clockOf(now));
}

/**
 * Does the token row still say exactly what was signed at mint? `missing` (a token minted before the
 * binding existed), `mismatch` (a row repointed at another run, version, send or recipient) or `ok`.
 * Never throws (`mismatch` on any fault).
 *
 * @returns {Promise<"ok"|"missing"|"mismatch">}
 */
export async function verifyLinkBinding(db, row) {
  try {
    const fields = bindingFields(row);
    const record = await readState(db, fields.reportId, LINK_BIND_PREFIX + fields.tokenId);
    if (!record) return "missing";
    if (!verifyMacValue(REPORT_LINK_BIND_FAMILY, canonicalJson(fields), record.mac).ok) return "mismatch";
    return "ok";
  } catch {
    return "mismatch";
  }
}

/* ------------------------------------------------------------------ the owner's run request */

/** The token-mac family of an owner's run request (Run now, Preview from the dashboard). */
export const REPORT_REQUEST_FAMILY = "report:request";

/** The reserved `report_state` key prefix an owner's run request seal lives under. */
export const RUN_REQUEST_PREFIX = "run_request:";

const EPOCH_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[0-9a-f]{32}$/;

function requestFields(request, { epoch, nonce, issuedAt }) {
  return {
    v: 2,
    epoch: text(epoch),
    nonce: text(nonce),
    issuedAt: Number(issuedAt),
    id: Number(request.id),
    reportId: text(request.reportId),
    kind: text(request.kind),
    requestedBy: text(request.requestedBy),
  };
}

/**
 * Sign an owner's run request right after the owner's own route inserted it: `report_run_requests` is
 * bot-writable, so a request that says `owner` counts only with this seal. The MAC covers the marks file's
 * `epoch`, a random 128-bit `nonce` (what makes the request once-only) and its `issuedAt` (what bounds how
 * long it may be used). Throws on a key or write problem.
 */
export async function sealRunRequest(db, request, { now, epoch, nonce, issuedAt } = {}) {
  const fields = requestFields(request, { epoch, nonce, issuedAt });
  if (!Number.isInteger(fields.id) || !fields.reportId || !EPOCH_RE.test(fields.epoch)
    || !NONCE_RE.test(fields.nonce) || !Number.isSafeInteger(fields.issuedAt) || fields.issuedAt < 0) {
    throw new Error("bad_input");
  }
  await ensureReportLinkKey(db);
  const mac = macToken(REPORT_REQUEST_FAMILY, canonicalJson(fields));
  await upsertState(db, fields.reportId, RUN_REQUEST_PREFIX + fields.id, { ...fields, mac }, clockOf(now));
}

/**
 * Does this claimed request carry the owner's seal under the CURRENT marks file's epoch? Answers
 * `{nonce, issuedAt}` from the verified seal, or null. Never throws.
 */
export async function verifyRunRequest(db, request, { epoch } = {}) {
  try {
    if (!EPOCH_RE.test(text(epoch))) return null;
    const id = Number(request?.id);
    const reportId = text(request?.reportId);
    if (!Number.isInteger(id) || !reportId) return null;
    const record = await readState(db, reportId, RUN_REQUEST_PREFIX + id);
    if (!record || typeof record !== "object") return null;
    const fields = requestFields(request, { epoch, nonce: record.nonce, issuedAt: record.issuedAt });
    if (!NONCE_RE.test(fields.nonce) || !Number.isSafeInteger(fields.issuedAt)) return null;
    if (!verifyMacValue(REPORT_REQUEST_FAMILY, canonicalJson(fields), record.mac).ok) return null;
    return { nonce: fields.nonce, issuedAt: fields.issuedAt };
  } catch {
    return null;
  }
}
