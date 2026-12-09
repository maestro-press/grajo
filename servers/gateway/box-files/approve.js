/**
 * Box files, phase 2a: what an APPROVED staged write does — the safety checks, the Box call, and the
 * read-back that decides whether Crow may say "done".
 *
 * The route (`../routes/box-files-pending.js`) hands this module the record it just verified (seal
 * checked, `.bin` re-hashed against the sealed `sha256`) and the owner's answer. Everything here is
 * decided from THAT record and from what Box answers by id — never from the AI's arguments:
 *
 *   step                  why
 *   root folder refused   Box answers 403 there, and a write into the root is never what was meant
 *   name read from Box    the card shows the file's and the folder's real name, by id, at display and
 *                         again here; only a NEW file's or folder's own name is the AI's (escaped)
 *   lock refused          a file locked by another person cannot be replaced; say who holds it
 *   unrecorded change     the sealed `expected_version_id` is null (Crow never recorded this file) or
 *                         Box's `file_version.id` is not the one sealed → Approve is blocked until the
 *                         owner presses "Replace anyway", which must carry the version id the CARD
 *                         showed (a hidden field) and is honoured only for that exact Box state
 *   same sha1             Box's current sha1 equals the staged one → "no change", nothing is sent
 *   403                   reported, never retried (`boxFetch` retries only a 401)
 *   etag                  the file's `etag` is read with the metadata and sent as `If-Match` on the
 *                         new-version POST, so a change between the read and the write is a 412 — the
 *                         request stays OPEN as an unrecorded change instead of overwriting it; and a
 *                         file Box answers with NO etag is refused the same way (nothing is written,
 *                         because there is no condition to write it with)
 *   read-back             after the write, the item is read AGAIN: sha1 and size for a file, a changed
 *                         `file_version.id` (or a higher top-level `version_number`) and the same RAW
 *                         name for a new version, name and parent for a folder or a copy. A match is
 *                         "done" (and the seen-version ledger is updated); anything else is "check in
 *                         Box"
 *
 * A new version sends NO `name` attribute: it replaces the CONTENT of the file Box already has, so the
 * escaped display name never reaches Box. The raw Box name is kept beside the display name and every
 * read-back is compared on it.
 *
 * Box's own error bodies are never read, never kept and never shown: every sentence here is fixed.
 */
import { createHash } from "node:crypto";
import { t } from "../dashboard/shared/i18n.js";
import { BoxFilesError } from "./client.js";
import { noteSeenVersion } from "./seen.js";

/** The upload host (a different origin from the API), as Box documents it. */
export const BOX_UPLOAD_URL = "https://upload.box.com/api/2.0/files/content";

/** The fields asked of each read. `version_number` and `etag` are TOP-LEVEL file fields: the
 *  `file_version` mini object carries only `id`, `type` and `sha1`. */
const FOLDER_FIELDS = "name,path_collection";
const FILE_FIELDS = "name,sha1,size,file_version,version_number,etag,modified_by,parent,lock";
const FILE_READ_BACK_FIELDS = "name,sha1,size,file_version,version_number,parent";
const FOLDER_READ_BACK_FIELDS = "name,parent";

/** The three outcomes a settled request can carry (the page shows each in its own words). */
export const BOX_PENDING_OUTCOME_STATES = Object.freeze(["done", "check_in_box", "failed"]);

/**
 * The failure reasons a settled outcome can carry (the approved `boxFiles.failure.*` keys), plus the
 * word a lock line uses when Box names no one (`boxFiles.unknownPerson`). Nothing here is derived from
 * Box's answer: every sentence is the operator-approved copy in the dashboard's i18n table.
 */
export const BOX_PENDING_FAILURE_CODES = Object.freeze([
  "refused", "request_failed", "not_connected", "seal", "bytes", "missing", "invalid", "expired",
  "root", "not_found", "store", "read_back",
]);

/** Reason → the approved i18n key it is rendered from. */
export const BOX_PENDING_FAILURE_KEYS = Object.freeze({
  ...Object.fromEntries(BOX_PENDING_FAILURE_CODES.map((code) => [code, `boxFiles.failure.${code}`])),
  unknown_person: "boxFiles.unknownPerson",
});

/** One approved sentence in the owner's language, or "" when the name has no key (never a fallback). */
export function boxPendingFailureText(name, lang = "en") {
  const key = BOX_PENDING_FAILURE_KEYS[name];
  return key ? t(key, lang) : "";
}

/**
 * The same sentences in ENGLISH: the exported constants every existing caller and log line reads.
 * The page renders them through `boxPendingFailureText`, so what it shows is the owner's language.
 */
export const BOX_PENDING_FAILURE_TEXT = Object.freeze(Object.fromEntries(
  Object.keys(BOX_PENDING_FAILURE_KEYS).map((name) => [name, boxPendingFailureText(name, "en")]),
));

/**
 * The invisible and control ranges a name is escaped in: control (`Cc`), format (`Cf` — the bidi
 * overrides, the zero-width marks, U+061C, U+00AD, U+FEFF and the tag block U+E0000–U+E007F), the
 * line/paragraph separators (`Zl`, `Zp`) and the three combining/selector ranges that can hide or
 * reorder what follows (U+034F, U+180E, U+FE00–U+FE0F).
 */
const CONTROL_AND_INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u180e\ufe00-\ufe0f]/gu;

/**
 * A name as the page may show it: every character in the set above becomes a visible `\uXXXX`
 * (`\u{XXXXX}` above the BMP). Nothing else about the name is changed, the cap counts CODE POINTS (so a
 * name of astral characters is never cut through a surrogate pair), and no markup is added here — the
 * page escapes the result again.
 */
export function cleanDisplayName(value, max = 255) {
  const text = typeof value === "string" ? Array.from(value).slice(0, Math.max(0, Number(max) || 0)).join("") : "";
  return text.replace(CONTROL_AND_INVISIBLE, (ch) => {
    const code = ch.codePointAt(0);
    return code > 0xffff
      ? `\\u{${code.toString(16).toUpperCase()}}`
      : `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

/** A name that may go into a multipart header: no quote, no backslash, no CR/LF. */
const headerSafeName = (name) => String(name || "file").replace(/["\\\r\n]/g, "_").slice(0, 255) || "file";

/** One Box read, as JSON. A 404 is `not_found`; anything else is `request_failed`. */
async function readJson(client, path) {
  const response = await client.boxFetch(path, { method: "GET", headers: { accept: "application/json" } });
  if (!response || !response.ok) {
    throw new BoxFilesError(response && response.status === 404 ? "not_found" : "request_failed");
  }
  try {
    return await response.json();
  } catch {
    throw new BoxFilesError("request_failed");
  }
}

/** One Box write. A 403 is `refused` (never retried), a 412 is `precondition` (the file moved between
 *  the read and the POST), anything else non-ok is `request_failed`. */
async function writeJson(client, url, init) {
  const response = await client.boxFetch(url, init);
  if (!response || !response.ok) {
    const status = (response && response.status) || 0;
    const code = status === 403 ? "refused"
      : status === 404 ? "not_found"
        : status === 412 ? "precondition"
          : "request_failed";
    throw new BoxFilesError(code);
  }
  // A copy answers with the new file; a new version answers with its entries; both may be empty.
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** POST-with-`attributes` multipart, the shape both Box upload endpoints take. */
function multipartBody({ boundary, attributes, filename, bytes }) {
  const head = Buffer.from(
    `--${boundary}\r\ncontent-disposition: form-data; name="attributes"\r\ncontent-type: application/json\r\n\r\n`
    + `${JSON.stringify(attributes)}\r\n`
    + `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${headerSafeName(filename)}"\r\n`
    + "content-type: application/octet-stream\r\n\r\n",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return Buffer.concat([head, bytes, tail]);
}

const boundaryOf = () => `crowboundary${createHash("sha256").update(String(Math.random()) + String(Date.now())).digest("hex").slice(0, 24)}`;

/**
 * The folder the card names. `path_collection` lists the folder's ANCESTORS only — Box never includes
 * the folder itself — so the display path is those names PLUS the folder's own name, ALWAYS appended:
 * the last segment is always the folder the file goes into, and a folder whose name happens to repeat
 * its parent's is still a segment of its own ("All Files / Reports / Reports"). Every segment is
 * escaped like any other Box name.
 */
function folderView(folder) {
  const entries = Array.isArray(folder?.path_collection?.entries) ? folder.path_collection.entries : [];
  const parts = entries
    .map((entry) => (typeof entry?.name === "string" ? cleanDisplayName(entry.name) : ""))
    .filter(Boolean);
  const own = typeof folder?.name === "string" ? cleanDisplayName(folder.name) : null;
  if (own) parts.push(own);
  return {
    id: folder?.id === undefined || folder?.id === null ? null : String(folder.id),
    name: own,
    path: parts.length ? parts.join(" / ") : null,
  };
}

/** A non-empty `etag` string, or null: a new version is only ever written conditionally. */
const etagOf = (file) => (typeof file?.etag === "string" && file.etag !== "" ? file.etag : null);

/** What the card needs about one open request. Names come from Box; the AI's own new name is escaped. */
function describeFailed(record, reason) {
  return { ok: false, reason, kind: record.op, file: null, folder: null, stagedName: null, unrecorded: false, lock: null };
}

/**
 * Read everything the card needs, by id. Never throws: a failure is `{ok: false, reason}` and the page
 * shows the request's own words without a Box-derived name.
 *
 * @param {{record: object, client: object}} args
 */
export async function describePendingRecord({ record, client } = {}) {
  try {
    if (record.op === "upload" || record.op === "create_folder") {
      const folder = folderView(await readJson(client, `/folders/${record.target.parent_id}?fields=${encodeURIComponent(FOLDER_FIELDS)}`));
      return {
        ok: true,
        kind: record.op,
        file: null,
        folder,
        stagedName: cleanDisplayName(record.target.name),
        unrecorded: false,
        lock: null,
      };
    }
    if (record.op === "new_version") {
      const meta = await readJson(client, `/files/${record.target.file_id}?fields=${encodeURIComponent(FILE_FIELDS)}`);
      const lock = meta?.lock && typeof meta.lock === "object"
        ? cleanDisplayName(meta.lock.created_by?.name || meta.lock.owned_by?.name || "") || null
        : null;
      const currentId = meta?.file_version?.id === undefined || meta?.file_version?.id === null ? null : String(meta.file_version.id);
      const rawName = typeof meta?.name === "string" ? meta.name : null;
      const expected = record.target.expected_version_id ?? null;
      return {
        ok: true,
        kind: record.op,
        file: {
          id: String(record.target.file_id),
          name: rawName === null ? "" : cleanDisplayName(rawName),
          // The RAW Box name is kept apart from the display name: a read-back is compared on what Box
          // says (`Contract\u200B.docx`), never on the escaped text the page shows.
          rawName,
          version: meta?.version_number ?? null,
          versionId: currentId,
          etag: typeof meta?.etag === "string" ? meta.etag : null,
          sha1: typeof meta?.sha1 === "string" ? meta.sha1 : null,
          modifiedBy: cleanDisplayName(meta?.modified_by?.name || "") || null,
        },
        folder: null,
        stagedName: null,
        // An UNRECORDED change is either a version Crow never recorded (a null expected version, e.g. a
        // file nobody downloaded or wrote), a current id different from the one sealed at staging, a
        // Box answer with no version at all, or one with NO ETAG (there would be no `If-Match` to guard
        // the write with) — all fail closed. The card warns and Approve stays disabled.
        unrecorded: expected === null || currentId === null || currentId !== expected || !etagOf(meta),
        lock,
      };
    }
    // copy: the SOURCE file's real name, by id, and the target folder.
    const [meta, folder] = await Promise.all([
      readJson(client, `/files/${record.target.file_id}?fields=${encodeURIComponent(FILE_FIELDS)}`),
      readJson(client, `/folders/${record.target.parent_id}?fields=${encodeURIComponent(FOLDER_FIELDS)}`),
    ]);
    const copyName = typeof meta?.name === "string" ? meta.name : null;
    return {
      ok: true,
      kind: record.op,
      file: {
        id: String(record.target.file_id),
        name: copyName === null ? "" : cleanDisplayName(copyName),
        rawName: copyName,
        version: meta?.version_number ?? null,
        versionId: meta?.file_version?.id === undefined || meta?.file_version?.id === null ? null : String(meta.file_version.id),
        etag: typeof meta?.etag === "string" ? meta.etag : null,
        sha1: typeof meta?.sha1 === "string" ? meta.sha1 : null,
        modifiedBy: cleanDisplayName(meta?.modified_by?.name || "") || null,
      },
      folder: folderView(folder),
      stagedName: record.target.name === null || record.target.name === undefined ? null : cleanDisplayName(record.target.name),
      unrecorded: false,
      lock: null,
    };
  } catch (err) {
    return describeFailed(record, err instanceof BoxFilesError ? err.code : "request_failed");
  }
}

/* --------------------------------------------------------------------- the write */

/** The outcome of an approve attempt, as the page shows it. */
const done = (record, extra = {}) => ({ state: "done", code: "done", record, ...extra });
const checkInBox = (record, code, extra = {}) => ({ state: "check_in_box", code: code || "read_back", record, ...extra });
const failed = (record, code, extra = {}) => ({ state: "failed", code, record, ...extra });

/**
 * Do the approved write. The caller has already verified the seal and the bytes.
 *
 * @param {{record: object, bytes: Buffer|null, client: object, crowHome: string|Function,
 *   replaceAnyway?: boolean, shownVersionId?: string|null, now?: number}} args `shownVersionId` is the
 *   version id the CARD showed (its hidden field): "Replace anyway" is only honoured for the exact Box
 *   state the owner was looking at.
 * @returns {Promise<{state: "done"|"check_in_box"|"failed"|"open", code: string, file?: string|null,
 *   name?: string|null}>}
 */
export async function approvePendingWrite({
  record, bytes = null, client, crowHome, replaceAnyway = false, shownVersionId = null, now,
} = {}) {
  const target = record.target;
  // 1. The root folder, again (the tool refuses it too; a doctored record does not get past this).
  if (["upload", "create_folder", "copy"].includes(record.op) && String(target.parent_id) === "0") {
    return failed(record, "root");
  }
  if (record.op === "new_version" && String(target.file_id) === "0") return failed(record, "root");
  if (record.op === "copy" && String(target.file_id) === "0") return failed(record, "root");

  // 2. Names and state, read from Box by id.
  const described = await describePendingRecord({ record, client });
  if (!described.ok) return failed(record, described.reason);
  const displayFile = described.file?.name || described.stagedName || null;
  // Box reports a file's content by `sha1`, and the request carries a `sha256`; the sha1 of the SAME
  // sealed bytes is computed here, so "same content" compares like with like.
  const stagedSha1 = Buffer.isBuffer(bytes) ? createHash("sha1").update(bytes).digest("hex") : null;
  if (described.lock) {
    return failed(record, "locked", { file: displayFile, name: described.lock });
  }

  if (record.op === "new_version") {
    // 3. An unrecorded Box-side change blocks the write until the owner says "Replace anyway" — and
    // that answer must name the version id the CARD showed, so a card rendered before another edit can
    // never authorise replacing the edit that landed after it.
    if (described.unrecorded) {
      const shown = shownVersionId === undefined || shownVersionId === null ? "" : String(shownVersionId);
      const current = String(described.file?.versionId ?? "");
      if (replaceAnyway !== true || shown === "" || current === "" || shown !== current) {
        return { state: "open", code: "unrecorded_change", record, file: displayFile };
      }
    }
    // 4. The same bytes Box already has are not a new version.
    if (described.file?.sha1 && stagedSha1 && described.file.sha1 === stagedSha1) {
      return failed(record, "no_change", { file: displayFile });
    }
    // 5. NO ETAG, NO WRITE. `If-Match: <etag>` is the only thing that makes this a CONDITIONAL write:
    // Box answering a file with no `etag` (or with a non-string one) means the guard cannot be sent, so
    // the request stays OPEN as an unrecorded change and nothing is uploaded — never an unconditional
    // overwrite of whatever landed between Crow's read and this POST. "Replace anyway" is refused too:
    // there is no version state to hold the answer to.
    if (!etagOf(described.file)) {
      return { state: "open", code: "unrecorded_change", record, file: displayFile };
    }
  }

  try {
    if (record.op === "upload") {
      const boundary = boundaryOf();
      const payload = await writeJson(client, BOX_UPLOAD_URL, {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, accept: "application/json" },
        body: multipartBody({
          boundary,
          attributes: { name: target.name, parent: { id: target.parent_id } },
          filename: target.name,
          bytes,
        }),
      });
      const id = payload?.entries?.[0]?.id ?? payload?.id ?? null;
      if (!id) return checkInBox(record, "read_back", { file: displayFile });
      const readBack = await readJson(client, `/files/${id}?fields=${encodeURIComponent(FILE_READ_BACK_FIELDS)}`);
      const matches = typeof readBack?.sha1 === "string" && readBack.sha1 === stagedSha1 && Number(readBack.size) === target.size;
      if (!matches) return checkInBox(record, "read_back", { file: displayFile });
      await noteSeenVersion({
        crowHome,
        fileId: String(id),
        versionId: String(readBack.file_version?.id ?? ""),
        sha1: readBack.sha1,
        now,
      });
      return done(record, { file: displayFile });
    }

    if (record.op === "new_version") {
      const boundary = boundaryOf();
      // NO `name` attribute: a new version replaces the CONTENT of the file Box already has, so the
      // name Box holds is left exactly as it is (never the escaped display name). `If-Match` carries the
      // etag the card showed, so a change between the read and the POST is a 412 instead of a silent
      // overwrite of somebody else's edit.
      const headers = { "content-type": `multipart/form-data; boundary=${boundary}`, accept: "application/json" };
      // Always present: step 5 refused the request when Box gave no etag to guard the write with. The
      // etag is read HERE, at approve time, so it only guards the gap between this read and the upload;
      // the version-id check (an unrecorded change needs "Replace anyway" bound to the id the card
      // showed) is the real protection.
      headers["if-match"] = etagOf(described.file);
      await writeJson(client, `/files/${target.file_id}/content`, {
        method: "POST",
        headers,
        body: multipartBody({
          boundary,
          attributes: {},
          filename: described.file?.rawName || "file",
          bytes,
        }),
      });
      const readBack = await readJson(client, `/files/${target.file_id}?fields=${encodeURIComponent(FILE_READ_BACK_FIELDS)}`);
      const shaMatches = typeof readBack?.sha1 === "string" && readBack.sha1 === stagedSha1 && Number(readBack.size) === target.size;
      // A real new version is a CHANGED `file_version.id` (the mini object Box always sends) or a higher
      // TOP-LEVEL `version_number`: either one moving is the proof, and neither moving is "check in Box".
      const versionBeforeId = described.file?.versionId ?? null;
      const versionAfterId = readBack?.file_version?.id === undefined || readBack?.file_version?.id === null
        ? null
        : String(readBack.file_version.id);
      const versionBefore = Number(described.file?.version);
      const versionAfter = Number(readBack?.version_number);
      const versionMoved = versionBeforeId !== null && versionAfterId !== null && versionAfterId !== versionBeforeId;
      const rose = Number.isFinite(versionBefore) && Number.isFinite(versionAfter) && versionAfter > versionBefore;
      // The read-back is compared on the RAW Box name: an invisible character in the name is displayed
      // escaped, but Box's own value is what must come back unchanged.
      const nameMatches = described.file?.rawName === null || described.file?.rawName === undefined
        ? true
        : readBack?.name === described.file.rawName;
      if (!shaMatches || !(versionMoved || rose) || !nameMatches) return checkInBox(record, "read_back", { file: displayFile });
      await noteSeenVersion({
        crowHome,
        fileId: String(target.file_id),
        versionId: String(readBack.file_version?.id ?? ""),
        sha1: readBack.sha1,
        now,
      });
      return done(record, { file: displayFile });
    }

    if (record.op === "create_folder") {
      const created = await writeJson(client, "/folders", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ name: target.name, parent: { id: target.parent_id } }),
      });
      const id = created?.id ?? null;
      if (!id) return checkInBox(record, "read_back", { file: described.stagedName });
      const readBack = await readJson(client, `/folders/${id}?fields=${encodeURIComponent(FOLDER_READ_BACK_FIELDS)}`);
      const nameMatches = readBack?.name === target.name;
      const parentMatches = String(readBack?.parent?.id ?? "") === String(target.parent_id);
      if (!nameMatches || !parentMatches) return checkInBox(record, "read_back", { file: described.stagedName });
      return done(record, { file: described.stagedName });
    }

    // copy
    const wantedName = target.name === null || target.name === undefined ? described.file?.rawName : target.name;
    const copied = await writeJson(client, `/files/${target.file_id}/copy`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        parent: { id: target.parent_id },
        ...(target.name === null || target.name === undefined ? {} : { name: target.name }),
      }),
    });
    const id = copied?.id ?? null;
    if (!id) return checkInBox(record, "read_back", { file: displayFile });
    const readBack = await readJson(client, `/files/${id}?fields=${encodeURIComponent(FILE_READ_BACK_FIELDS)}`);
    // The name is compared on the RAW name (the source's Box name, or the new name the owner asked for):
    // the escaped display name is what the PAGE shows, never what Box is expected to answer.
    const nameMatches = readBack?.name === wantedName;
    const parentMatches = String(readBack?.parent?.id ?? "") === String(target.parent_id);
    if (!nameMatches || !parentMatches) return checkInBox(record, "read_back", { file: displayFile });
    return done(record, { file: displayFile });
  } catch (err) {
    const code = err instanceof BoxFilesError ? err.code : "request_failed";
    // Box refused the write because the file changed between the read and the POST (412): nothing
    // landed, and the request stays OPEN as an unrecorded change the owner can look at again.
    if (code === "precondition" && record.op === "new_version") {
      return { state: "open", code: "unrecorded_change", record, file: displayFile };
    }
    return failed(record, code, { file: displayFile });
  }
}