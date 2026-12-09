/**
 * The owner's BELL and the owner's ASKS for a private map layer a bot or a session asked for.
 *
 * WHY THIS IS SEPARATE FROM THE RELEASE STORE. `private-release.js` holds the MAC key, so it is host-only
 * and may not sit on a bot-reachable load path. This module holds NO KEY: it writes two host files outside
 * crow.db (a contained bot can write crow.db, and a notice cap or an ask list stored there would be the
 * bot's to rewrite) and renders the one approved sentence. `private-release.js` installs it into
 * `servers/shared/private-release-seam.js`.
 *
 * THE TWO FILES, through the shared host-ledger engine and the cross-process secrets lock:
 *   - `report-private-notices.json` — `<report>:<destination>:<revision>` → when the owner was last told.
 *     The cap is ONE notice per key per 24 h (`noticeBudget`), so a bot that asks in a loop cannot ring the
 *     bell in a loop. A missing file is an empty cap (nothing has been rung).
 *   - `report-private-asks.json` — `<report>:<destination>` → the run, the revision, the artifact version the
 *     run's seal names and the layer ids a refusal was about, so the owner's page can offer "Allow" with the
 *     bot or session NAMED from its verified definition/record. Pruned after 30 days; capped so one bot
 *     cannot fill the disk.
 *
 * NEITHER FILE IS EVER FAIL-SILENT (round 3, item 5). An expired entry is pruned before the size check, and a
 * file that still cannot be used — unparsable, not this ledger's shape, or past its cap with the expired
 * entries gone — is reset to empty under the lock with ONE operator line, so notices and asks start working
 * again instead of stopping for good. A file that is not a private regular file of ours is left alone (and the
 * bell is not rung): a fault must not become a flood. Neither file decides a release: they carry only a
 * notice's cap and a question's record, so resetting one fails open on nothing but a courtesy.
 *
 * NOTHING HERE DECIDES ANYTHING. It records that a question was asked and tells the owner once. The
 * refusal itself is made by `layer-privacy.js`, and the yes is written by `private-release.js` from the
 * owner's own page or CLI.
 */
import { join } from "node:path";
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { readLedgerFile, writeLedgerFile } from "../../shared/host-ledger.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { createNotification } from "../../shared/notifications.js";
import { safeText } from "../../shared/sync-outbox-review.js";
import { fill, t } from "../dashboard/shared/i18n.js";
import { isBoundarySetId } from "../../shared/boundary-sets.js";

/** The host ledger of "the owner was told" (outside crow.db). */
export const NOTICE_LEDGER_FILE = "report-private-notices.json";

/** The host ledger of the questions a bot or a session asked (outside crow.db). */
export const ASK_LEDGER_FILE = "report-private-asks.json";

/** Both files are small; past this they are pruned, and past that reset (never fail silent). */
export const MAX_NOTICE_LEDGER_BYTES = 1024 * 1024;
export const MAX_ASK_LEDGER_BYTES = 1024 * 1024;

/**
 * The HARD read cap: a ledger past its soft cap is read once (only) so its expired entries can be pruned and
 * the file shrunk. Anything bigger than this, or not a private regular file of ours, is never used.
 */
const MAX_REPAIR_READ_BYTES = 16 * 1024 * 1024;

/** The ledger documents' version. */
const LEDGER_VERSION = 1;

/** One notice per key per this window. */
export const NOTICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** An ask older than this is not worth showing. */
export const ASK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** The most asks one home keeps; past it the OLDEST is dropped, never the newest. */
export const MAX_ASKS = 500;

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

function clockOf(now) {
  return Number.isFinite(Number(now)) ? Number(now) : Date.now();
}

function homeOf(opts) {
  return opts && opts.crowHome ? opts.crowHome : resolveCrowHome();
}

function pathOf(home, name) {
  return join(home, "secrets", name);
}

/** One operator line per file, so a ledger that keeps needing repair never floods the log. */
const repairedFiles = new Set();

function noteRepair(path, label, why) {
  if (repairedFiles.has(path)) return;
  repairedFiles.add(path);
  console.warn(`[private-layers] reset the ${label} (${path}): ${why}. Notices and asks start over.`);
}

/** Is this path a private regular file of this user? A symlink or a foreign file is never reset. */
function isOurFile(path) {
  try {
    const st = lstatSync(path);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    return st.isFile() && (st.mode & 0o077) === 0 && (uid === null || st.uid === uid);
  } catch {
    return false;
  }
}

/** Drop notice entries past their window: a ledger that can never forget cannot grow without bound. */
function pruneNotices(entries, at) {
  for (const [key, value] of Object.entries(entries)) {
    const seen = Number(value);
    if (!Number.isFinite(seen) || at - seen >= NOTICE_WINDOW_MS) delete entries[key];
  }
  return entries;
}

/** Drop expired asks, then the OLDEST past the cap (never the newest, never a live one). */
function pruneAsks(entries, at) {
  for (const [key, entry] of Object.entries(entries)) {
    const seen = Number(entry && entry.at);
    if (!Number.isFinite(seen) || at - seen >= ASK_WINDOW_MS) delete entries[key];
  }
  const keys = Object.keys(entries);
  if (keys.length > MAX_ASKS) {
    keys.sort((a, b) => Number(entries[a]?.at || 0) - Number(entries[b]?.at || 0));
    for (const stale of keys.slice(0, keys.length - MAX_ASKS)) delete entries[stale];
  }
  return entries;
}

/**
 * One ledger file as it may be USED, pruning what it can no longer need and never failing silent on a file it
 * cannot use: an unparsable file, a file that is not this ledger's shape, or one still past its size cap with
 * the expired entries gone answers `reset` (the caller writes an empty ledger), so notices and asks start
 * working again rather than stopping for good. A file that is not a private regular file of ours (a symlink,
 * another user's, group/world readable) is a `fault` and is left untouched. These files decide only notices
 * and asks — never a release — so resetting one fails open on nothing but a courtesy.
 *
 * @returns {{entries: object[], exists?: boolean, shrank?: boolean, reset?: string, fault?: string}}
 */
function loadLedger(path, maxBytes, label, prune, at) {
  let read;
  try {
    read = readLedgerFile(path, { label, maxBytes: MAX_REPAIR_READ_BYTES });
  } catch {
    return { fault: "unreadable" };
  }
  if (!read.exists) return { entries: {}, exists: false };
  if (read.unsafe) {
    // Not ours (a symlink, another user's file, group/other bits): never read, never reset.
    if (!isOurFile(path)) return { fault: "unreadable" };
    return { entries: {}, reset: "it was past its size cap" };
  }
  if (read.corrupt) return { entries: {}, reset: "it does not read as JSON" };
  const doc = read.doc;
  if (doc.v !== LEDGER_VERSION || doc.entries == null || typeof doc.entries !== "object" || Array.isArray(doc.entries)) {
    return { entries: {}, reset: "it is not this ledger's shape" };
  }
  const before = Object.keys(doc.entries).length;
  const entries = prune ? prune({ ...doc.entries }, at) : { ...doc.entries };
  if (Buffer.byteLength(JSON.stringify({ v: LEDGER_VERSION, entries })) > maxBytes) {
    return { entries: {}, reset: "it is still past its size cap after pruning" };
  }
  // A read that dropped expired entries SHRINKS the file on disk too, so it never has to be re-read whole.
  return { entries, exists: true, shrank: Object.keys(entries).length !== before };
}

/**
 * A ledger as a READER may use it, pruned: a file that had to be pruned or repaired is rewritten on disk (under
 * the lock, from a fresh read), so one that grew past its cap shrinks back instead of staying there. Never
 * throws; an unusable file reads as empty (`reset`) and its rewrite is best effort (a courtesy, not a
 * decision).
 */
async function readLedger(path, maxBytes, label, prune, at) {
  const first = loadLedger(path, maxBytes, label, prune, at);
  if (first.fault) return { fault: first.fault, entries: {} };
  if (!first.reset && !first.shrank) return { entries: first.entries, exists: first.exists };
  try {
    return await withSecretsFileLock(path, () => {
      const again = loadLedger(path, maxBytes, label, prune, at);
      if (again.fault) return { fault: again.fault, entries: {} };
      if (again.reset) {
        writeLedgerFile(path, { v: LEDGER_VERSION, entries: {} });
        noteRepair(path, label, again.reset);
        return { entries: {}, exists: true, reset: true };
      }
      if (again.shrank) writeLedgerFile(path, { v: LEDGER_VERSION, entries: again.entries });
      return { entries: again.entries, exists: again.exists };
    });
  } catch {
    // The answer below still lets the next ask ring the bell again.
    return { entries: first.reset ? {} : first.entries, exists: true, reset: first.reset === true };
  }
}

/** Read-modify-write one ledger under the cross-process lock. A file it cannot use is reset, never refused. */
function updateLedger(path, maxBytes, label, prune, at, mutate) {
  return withSecretsFileLock(path, () => {
    const current = loadLedger(path, maxBytes, label, prune, at);
    if (current.fault) throw Object.assign(new Error("ledger_unusable"), { code: "ledger_unusable" });
    if (current.reset) noteRepair(path, label, current.reset);
    const entries = { ...(current.entries || {}) };
    const answer = mutate(entries);
    writeLedgerFile(path, { v: LEDGER_VERSION, entries });
    return answer;
  });
}

/* ------------------------------------------------------------------------------ the words */

/**
 * The approved SHORT name of one destination (plan list A). `bot` and `session` carry their own subject,
 * which the caller supplies from a VERIFIED source — never from a request.
 *
 * @param {string} destination
 * @param {string} lang "en" or "es"
 * @param {{bot?: string, session?: string}} [who]
 * @returns {string}
 */
export function destinationName(destination, lang = "en", who = {}) {
  const value = text(destination);
  if (value === "email_full") return t("projectReports.privateLayers.nameEmailFull", lang);
  if (value === "share_link") return t("projectReports.privateLayers.nameShareLink", lang);
  if (value === "publish") return t("projectReports.privateLayers.namePublish", lang);
  if (value === "blog") return t("projectReports.privateLayers.nameBlog", lang);
  if (value.startsWith("bot:")) {
    return fill(t("projectReports.privateLayers.nameBot", lang), { bot: safeText(who.bot || value.slice(4)) });
  }
  if (value.startsWith("grant:")) {
    return fill(t("projectReports.privateLayers.nameSession", lang), {
      session: safeText(who.session || value.slice(6)),
    });
  }
  // An unknown destination never becomes words of its own: it is shown as the code the owner can search for.
  return safeText(value);
}

/** The list A join: " or " / " o ". */
export function destinationNames(destinations, lang = "en", who = {}) {
  const joiner = lang === "es" ? " o " : " or ";
  return (Array.isArray(destinations) ? destinations : [])
    .map((destination) => destinationName(destination, lang, who))
    .filter(Boolean)
    .join(joiner);
}

/** The one approved owner-notice sentence (string 5), safe for a bell. */
export function privateLayersNoticeText({ title, layers, destinations, lang = "en", who } = {}) {
  const names = (Array.isArray(layers) ? layers : [])
    .map((layer) => safeText(layer))
    .filter(Boolean)
    .join(", ") || t("projectReports.privateLayers.unknownLayers", lang);
  return safeText(fill(t("projectReports.privateLayers.notice", lang), {
    report: safeText(title),
    layers: names,
    destination: destinationNames(destinations, lang, who),
  }));
}

/* ---------------------------------------------------------------------------- the notice cap */

/**
 * Is one notice due for this key, and record it if so. One per (report, destination, revision) per 24 h.
 * A ledger that cannot be USED is pruned, or reset when it still cannot be used (see the header), so the
 * bell keeps working; only a file that is not ours at all answers NO (a fault must not become a flood).
 *
 * @param {{reportId: string, destination: string, recipeRev: *, now?: number, crowHome?: string}} input
 * @returns {boolean} true when this call took the slot
 */
export async function noticeBudget({ reportId, destination, recipeRev, now, crowHome } = {}) {
  const id = text(reportId);
  const dest = text(destination);
  if (!id || !dest) return false;
  const at = clockOf(now);
  const key = `${id}:${dest}:${text(recipeRev)}`;
  const path = pathOf(homeOf({ crowHome }), NOTICE_LEDGER_FILE);
  try {
    return updateLedger(path, MAX_NOTICE_LEDGER_BYTES, "private-layer notice ledger", pruneNotices, at, (entries) => {
      for (const [entryKey, value] of Object.entries(entries)) {
        const seen = Number(value);
        if (!Number.isFinite(seen) || at - seen >= NOTICE_WINDOW_MS) delete entries[entryKey];
      }
      const prior = Number(entries[key]);
      if (Number.isFinite(prior) && at - prior < NOTICE_WINDOW_MS) return false;
      entries[key] = at;
      return true;
    });
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------------ the asks */

/** One ask key: `<report>:<destination>`. */
function askKey(reportId, destination) {
  return `${text(reportId)}:${text(destination)}`;
}

/**
 * Remember that a bot or a session asked for these layers, so the owner's page can offer the yes with the
 * requester named from its VERIFIED record. Only the ids travel; the titles are read fresh from the receipts
 * (and the sealed run) when the page renders.
 *
 * @returns {Promise<boolean>} whether the ask was stored
 */
export async function recordPrivateLayerAsk({
  reportId, destination, runId, recipeRev, layerIds, artifactId, n, now, crowHome,
} = {}) {
  const id = text(reportId);
  const dest = text(destination);
  if (!id || !dest) return false;
  const ids = [...new Set((Array.isArray(layerIds) ? layerIds : []).filter(isBoundarySetId))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!ids.length) return false;
  const at = clockOf(now);
  const path = pathOf(homeOf({ crowHome }), ASK_LEDGER_FILE);
  try {
    return updateLedger(path, MAX_ASK_LEDGER_BYTES, "private-layer ask ledger", pruneAsks, at, (entries) => {
      for (const [entryKey, entry] of Object.entries(entries)) {
        const seen = Number(entry && entry.at);
        if (!Number.isFinite(seen) || at - seen >= ASK_WINDOW_MS) delete entries[entryKey];
      }
      entries[askKey(id, dest)] = {
        destination: dest,
        run_id: text(runId) || null,
        recipe_rev: text(recipeRev) || null,
        artifact_id: text(artifactId) || null,
        artifact_n: Number.isInteger(Number(n)) && Number(n) > 0 ? Number(n) : null,
        layer_ids: ids,
        at,
      };
      const keys = Object.keys(entries);
      if (keys.length > MAX_ASKS) {
        keys.sort((a, b) => Number(entries[a]?.at || 0) - Number(entries[b]?.at || 0));
        for (const stale of keys.slice(0, keys.length - MAX_ASKS)) delete entries[stale];
      }
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * Every ask this home holds for one report, newest first. Unreadable answers an empty list plus `fault`, and
 * the page then shows nothing rather than guessing.
 *
 * @returns {Promise<{asks: {destination: string, runId: string|null, recipeRev: string|null,
 *   layerIds: string[], at: number}[], fault: string|null}>}
 */
export async function listPrivateLayerAsks({ reportId, now, crowHome } = {}) {
  const id = text(reportId);
  if (!id) return { asks: [], fault: null };
  const at = clockOf(now);
  const read = await readLedger(pathOf(homeOf({ crowHome }), ASK_LEDGER_FILE), MAX_ASK_LEDGER_BYTES,
    "private-layer ask ledger", pruneAsks, at);
  if (read.fault) return { asks: [], fault: read.fault };
  const asks = [];
  const prefix = `${id}:`;
  for (const [key, entry] of Object.entries(read.entries)) {
    if (!key.startsWith(prefix) || entry == null || typeof entry !== "object") continue;
    const seen = Number(entry.at);
    if (!Number.isFinite(seen) || at - seen >= ASK_WINDOW_MS) continue;
    const destination = text(entry.destination) || key.slice(prefix.length);
    const layerIds = (Array.isArray(entry.layer_ids) ? entry.layer_ids : []).filter(isBoundarySetId);
    if (!destination || !layerIds.length) continue;
    asks.push({
      destination,
      runId: entry.run_id == null ? null : text(entry.run_id),
      recipeRev: entry.recipe_rev == null ? null : text(entry.recipe_rev),
      artifactId: entry.artifact_id == null ? null : text(entry.artifact_id),
      n: entry.artifact_n == null ? null : Number(entry.artifact_n),
      layerIds,
      at: seen,
    });
  }
  asks.sort((a, b) => b.at - a.at);
  return { asks, fault: null };
}

/** Forget one ask ("Not now", or once the owner allowed it). Never throws; returns whether it changed. */
export async function dropPrivateLayerAsk({ reportId, destination, crowHome } = {}) {
  const id = text(reportId);
  const dest = text(destination);
  if (!id || !dest) return false;
  const path = pathOf(homeOf({ crowHome }), ASK_LEDGER_FILE);
  try {
    // No pruning on the way in: a drop removes ITS OWN key and nothing else — a question older than the ask
    // window is still the owner's to dismiss.
    return updateLedger(path, MAX_ASK_LEDGER_BYTES, "private-layer ask ledger", null, Date.now(), (entries) => {
      const key = askKey(id, dest);
      if (!Object.hasOwn(entries, key)) return false;
      delete entries[key];
      return true;
    });
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------- the bell */

/** The stable identity of one refused requirement, for the ask record. */
export function askIdentity(destination, runId, recipeRev) {
  return createHash("sha256").update(`${text(destination)}\0${text(runId)}\0${text(recipeRev)}`).digest("hex");
}

/**
 * Record the ask and ring the owner's ONE notice for it. Only the report id goes in the metadata, so the
 * notice opens the report (where the owner chooses) and never carries an action that allows anything.
 *
 * @returns {Promise<boolean>} whether the bell rang (false when the cap had already been used)
 */
export async function notePrivateLayerAsk({
  db, report, runId, destination, recipeRev, layers, title, actionUrl, artifactId, n, now, crowHome,
} = {}) {
  const reportId = text(report && report.id);
  if (!db || !reportId || !text(destination)) return false;
  await recordPrivateLayerAsk({
    reportId, destination, runId, recipeRev,
    layerIds: (Array.isArray(layers) ? layers : []).map((layer) => text(layer && layer.id)).filter(isBoundarySetId),
    artifactId, n, now, crowHome,
  });
  if (!(await noticeBudget({ reportId, destination, recipeRev, now, crowHome }))) return false;
  const lang = "en";
  const body = privateLayersNoticeText({
    title: text(title) || reportId, layers: (Array.isArray(layers) ? layers : []).map((layer) => layer && layer.title),
    destinations: [destination], lang,
  });
  try {
    await createNotification(db, {
      title: t("projectReports.privateLayers.warningTitle", lang),
      body,
      type: "report",
      source: "reports",
      priority: "high",
      essential: true,
      action_url: actionUrl || null,
      metadata: { reportId, reason: "private_layer" },
    });
    return true;
  } catch {
    return false;
  }
}