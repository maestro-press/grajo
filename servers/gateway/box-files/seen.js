/**
 * Box files, phase 2a: the last version of each file Crow saw or wrote
 * (`<CROW_HOME>/secrets/box-files-seen.json`).
 *
 * "No surprise overwrites": before replacing a file with a new version, Crow compares Box's current
 * `file_version.id` with the version it last recorded here. If Box has moved on since, the approval
 * card says so and Approve is disabled until the owner presses "Replace anyway". The ledger is an owner
 * file, never a `crow.db` table, for the same reason the pending requests are: a contained bot has
 * `crow.db` read-write, and this records what the OWNER's Crow has seen.
 *
 * The document is `{version: 1, files: {"<file id>": {version_id, sha1, seen_at}}}`. The reader and the
 * writer are `./host-file.js`'s rules — a real 0700 directory, `O_NOFOLLOW`, owner-only, capped — and
 * every write is atomic. A ledger that cannot be read is simply "Crow has seen nothing", which makes
 * the card's unrecorded-change warning impossible to raise: the reader answers `ok: false` with a
 * reason, and the caller decides. Writing is ONE writer under the cross-process file lock
 * (`servers/shared/secrets-file-lock.js`), so two gateway processes cannot lose each other's entry.
 */
import { dirname, join } from "node:path";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { readSecretJson, trustedDir, writeSecretFileAtomic } from "./host-file.js";

/** The file's name inside `<CROW_HOME>/secrets`. */
export const BOX_FILES_SEEN_FILE = "box-files-seen.json";
/** A ledger of names and version ids for a few hundred files; anything larger is not one. */
export const BOX_FILES_SEEN_MAX_BYTES = 1024 * 1024;
/** How many files the ledger keeps (the oldest entries are dropped past it). */
export const BOX_FILES_SEEN_MAX_FILES = 5000;
const DOC_VERSION = 1;
const FILE_ID_RE = /^[0-9]{1,20}$/;

const homeOf = (crowHome) => (typeof crowHome === "function" ? crowHome() : crowHome) || resolveCrowHome();

/** `<CROW_HOME>/secrets/box-files-seen.json`. */
export function boxSeenVersionPath(crowHome) {
  return join(String(homeOf(crowHome)), "secrets", BOX_FILES_SEEN_FILE);
}

/** The parsed ledger as this module's own shape, or `{files: {}, reason}`. */
function toFiles(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { files: {}, reason: "invalid" };
  if (Number(parsed.version) !== DOC_VERSION) return { files: {}, reason: "invalid" };
  if (!parsed.files || typeof parsed.files !== "object" || Array.isArray(parsed.files)) return { files: {}, reason: "invalid" };
  const files = {};
  for (const [fileId, entry] of Object.entries(parsed.files)) {
    if (!FILE_ID_RE.test(fileId)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.version_id !== "string" || entry.version_id === "") continue;
    files[fileId] = {
      versionId: entry.version_id,
      sha1: typeof entry.sha1 === "string" && entry.sha1 !== "" ? entry.sha1 : null,
      seenAt: typeof entry.seen_at === "string" ? entry.seen_at : null,
    };
  }
  return { files, reason: null };
}

/**
 * What Crow last saw, per file: `{ok, files: {fileId: {versionId, sha1, seenAt}}, reason}`. A missing
 * ledger is `{ok: true, files: {}}` (Crow has seen nothing yet); an unsafe or unparseable one is
 * `{ok: false, files: {}}` with the reason, which the caller treats as "nothing recorded".
 */
export function readSeenVersions({ crowHome } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, files: {}, reason: "no_home" };
  const dir = trustedDir(dirname(boxSeenVersionPath(home)));
  if (!dir.dir) return { ok: dir.reason === "missing", files: {}, reason: dir.reason };
  const read = readSecretJson(boxSeenVersionPath(home), { maxBytes: BOX_FILES_SEEN_MAX_BYTES });
  if (read.reason === "missing") return { ok: true, files: {}, reason: null };
  if (read.reason) return { ok: false, files: {}, reason: read.reason };
  const { files, reason } = toFiles(read.value);
  return { ok: reason === null, files, reason };
}

/** The version id Crow last recorded for one file, or null. */
export function seenVersionOf({ crowHome, fileId } = {}) {
  if (!FILE_ID_RE.test(String(fileId))) return null;
  const read = readSeenVersions({ crowHome });
  return read.files[String(fileId)]?.versionId ?? null;
}

const iso = (now) => new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString();

/**
 * Record the version of `fileId` Crow just saw or wrote. Under the cross-process lock, read-modify-write
 * so a concurrent gateway's entry is kept. A ledger that cannot be read is REPLACED by this entry only
 * when it is missing; an unsafe or unparseable one is left exactly as it is (nothing is written), which
 * the caller may log but never treats as an error the owner must act on.
 *
 * @returns {{ok: boolean, reason: string|null}}
 */
export async function noteSeenVersion({ crowHome, fileId, versionId, sha1 = null, now } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, reason: "no_home" };
  if (!FILE_ID_RE.test(String(fileId))) return { ok: false, reason: "invalid" };
  if (typeof versionId !== "string" || versionId === "") return { ok: false, reason: "invalid" };
  const path = boxSeenVersionPath(home);
  const dir = trustedDir(dirname(path));
  if (!dir.dir) return { ok: false, reason: dir.reason };
  return withSecretsFileLock(path, () => {
    const read = readSecretJson(path, { maxBytes: BOX_FILES_SEEN_MAX_BYTES });
    if (read.reason && read.reason !== "missing") return { ok: false, reason: read.reason };
    const current = read.reason === "missing" ? { files: {}, reason: null } : toFiles(read.value);
    if (current.reason) return { ok: false, reason: current.reason };
    const files = { ...current.files };
    files[String(fileId)] = { versionId: String(versionId), sha1: typeof sha1 === "string" && sha1 !== "" ? sha1 : null, seenAt: iso(now) };
    // Keep the ledger bounded: drop the entries seen longest ago.
    const ids = Object.keys(files);
    if (ids.length > BOX_FILES_SEEN_MAX_FILES) {
      ids.sort((a, b) => String(files[a].seenAt || "").localeCompare(String(files[b].seenAt || "")));
      for (const id of ids.slice(0, ids.length - BOX_FILES_SEEN_MAX_FILES)) delete files[id];
    }
    const doc = {
      version: DOC_VERSION,
      files: Object.fromEntries(Object.entries(files).map(([id, entry]) => [id, {
        version_id: entry.versionId,
        sha1: entry.sha1,
        seen_at: entry.seenAt,
      }])),
    };
    try {
      writeSecretFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`);
      return { ok: true, reason: null };
    } catch {
      return { ok: false, reason: "write" };
    }
  });
}