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
 * THE TASK AND THE COMMENT (phase 2b) are approved from the same sealed record, and both re-read Box
 * before they write anything:
 *
 *   step                  why
 *   dry run again         a task that appeared since staging with the same message and the same people
 *                         is a duplicate ("duplicate task"); the same message for other people is
 *                         "half-assigned" and the card names who differs. Nothing is sent. A file with
 *                         more tasks than one dry run may read is "check in Box", never guessed at.
 *   address book again    every sealed assignee login must STILL be on the owner's list (a file, and a
 *                         file can be corrected between staging and the yes): one that is gone is
 *                         "not in your Box address book" and nothing is sent.
 *   folder people again   every assignee must still be somebody the file's OWN parent folder reaches
 *                         (a collaboration, or the folder's owner), and every comment mention's Box user
 *                         id is read NOW from that same place — never copied from another comment, which
 *                         is how R4 tagged the wrong person. A login that is not there is "not a
 *                         collaborator" and nothing is posted or assigned.
 *   one task, then its    the task is POSTed once, then one assignment per login IN ORDER. A failure
 *   assignments           STOPS: nothing is retried, nothing is re-sent and the task is never deleted —
 *                         the request ends as "check in Box", because part of it may exist.
 *   read-back             the assignee logins AND the task's own message/action/completion rule/due date
 *                         (the due date by its date part) for a task, or `message`/`tagged_message` for a
 *                         comment, are read back and compared with what was sealed. A comment's tag text
 *                         is built ONLY from the owner's address-book name (`mentionName`) and the tags
 *                         are COUNTED against the sealed mentions, so the text Box receives names exactly
 *                         the people the owner approved. A match is "done"; anything else is "check in
 *                         Box".
 *
 * Box's own error bodies are never read, never kept and never shown: every sentence here is fixed.
 */
import { createHash } from "node:crypto";
import { boxFilesFolders, boxFilesGranted } from "../../shared/box-files-bot-flag.js";
import { t } from "../dashboard/shared/i18n.js";
import { BoxFilesError } from "./client.js";
import { readJsonCapped } from "./read-json.js";
import { judgeFolderInScope, judgeItemInScope } from "./scope.js";
import { noteSeenVersion } from "./seen.js";
import { matchPerson, peopleForMatching, mentionName, peopleNameOf } from "./people.js";
import {
  BOX_MENTION_OPEN, boxDueAt, buildTaggedMessage, fileAccess, folderPeople, messageHasLookalike,
  mentionMarkupCount, mentionTokens, mentionUserOf, readFileHead, readTaskAssigneeLogins, readTaskDetail,
  recentSameComment, taskDryRun, taskMatchesSealed,
} from "./tasks.js";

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
 * The same set for a MESSAGE, without the two controls a message may carry: a newline and a tab stay
 * exactly as they are, because the card draws the message in a `white-space: pre-wrap` block and a line
 * break the owner wrote is a line break the owner must see.
 */
const CONTROL_AND_INVISIBLE_IN_MESSAGE = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u180e\ufe00-\ufe0f]/gu;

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

/**
 * A MESSAGE as the page may show it — the whole of it. `max` is the message's OWN cap
 * (`BOX_TASK_MESSAGE_MAX` / `BOX_COMMENT_MESSAGE_MAX`, which the seal already enforced), never a display
 * width: the card is the owner's last look at what Box will receive, so a preview that cut the text
 * could hide words the owner is approving. A newline and a tab are kept as themselves (the block is
 * `white-space: pre-wrap`); every other control, format, separator and selector character shows as a
 * visible `\uXXXX`, exactly like a name. For any message that reached a seal, this is the identity.
 */
export function cleanDisplayMessage(value, max) {
  const cap = Math.max(0, Number(max) || 0);
  const text = typeof value === "string" ? Array.from(value).slice(0, cap).join("") : "";
  return text.replace(CONTROL_AND_INVISIBLE_IN_MESSAGE, (ch) => {
    const code = ch.codePointAt(0);
    return code > 0xffff
      ? `\\u{${code.toString(16).toUpperCase()}}`
      : `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

/**
 * A person's name as the card shows it: `cleanDisplayName` first (so a control, bidi or zero-width
 * character in a name Box handed back shows as a visible `\uXXXX`), then the three characters Box's own
 * mention markup is built from removed. A name is DISPLAYED text, and the card must not LOOK like it
 * carries a tag either — a reader cannot tell a forged tag from a real one. The card's people list and
 * the people it names in a half-assigned diff both go through this one function.
 */
export function cardPersonName(value) {
  return cleanDisplayName(typeof value === "string" ? value : "").replace(/[[\]@]/g, "");
}

/** A name that may go into a multipart header: no quote, no backslash, no CR/LF. */
const headerSafeName = (name) => String(name || "file").replace(/["\\\r\n]/g, "_").slice(0, 255) || "file";

/** One Box read, as JSON. A 404 is `not_found`; anything else is `request_failed` (byte-capped). */
async function readJson(client, path) {
  const response = await client.boxFetch(path, { method: "GET", headers: { accept: "application/json" } });
  if (!response || !response.ok) {
    throw new BoxFilesError(response && response.status === 404 ? "not_found" : "request_failed");
  }
  return readJsonCapped(response);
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
  return {
    ok: false,
    reason,
    kind: record.op,
    file: null,
    folder: null,
    stagedName: null,
    unrecorded: false,
    lock: null,
    people: [],
    mentions: [],
    repeat: false,
  };
}

/**
 * The people a task or comment card shows, by login: Box's own display name when Box answers one (read
 * from the file's own parent folder's collaborations, plus the folder's owner), else the owner's
 * address-book name, else the login. A Box read that fails only costs the Box names: the address book
 * still has them, and the card is about people the owner already wrote down.
 *
 * @returns {Promise<{people: Array<{login: string, name: string}>, folderPeople: object|null}>}
 */
async function displayPeople({ client, fileId, logins = [], crowHome } = {}) {
  const { people: book } = peopleForMatching({ crowHome });
  // Nobody to name (a plain comment): no read of the folder is needed at all.
  if (logins.length === 0) return { people: [], folderPeople: null };
  let folder = null;
  try {
    const head = await readFileHead({ client, fileId });
    if (head.parentId) folder = await folderPeople({ client, folderId: head.parentId });
  } catch {
    folder = null;
  }
  const people = logins.map((login) => {
    const fromBox = folder ? (mentionUserOf({ people: folder, login })?.name || "") : "";
    return { login, name: fromBox || peopleNameOf({ people: book, login }) || login };
  });
  return { people, folderPeople: folder };
}

/**
 * Read everything the card needs, by id. Never throws: a failure is `{ok: false, reason}` and the page
 * shows the request's own words without a Box-derived name.
 *
 * @param {{record: object, client: object}} args
 */
export async function describePendingRecord({ record, client, crowHome, now } = {}) {
  try {
    // phase 2b: a task and a comment are about a FILE and PEOPLE, so the card reads the file's real name
    // by id and every person's display name the same way. A comment's card also carries the repeat
    // warning (the same text on this file in the last seven days) — a warning, never a refusal.
    if (record.op === "task" || record.op === "comment") {
      const head = await readFileHead({ client, fileId: record.target.file_id });
      const logins = record.op === "task" ? record.target.assignees : record.target.mentions;
      const display = await displayPeople({ client, fileId: record.target.file_id, logins, crowHome });
      return {
        ok: true,
        kind: record.op,
        file: {
          id: head.id,
          name: cleanDisplayName(head.rawName),
          rawName: head.rawName,
          parentId: head.parentId,
        },
        folder: null,
        stagedName: null,
        unrecorded: false,
        lock: null,
        people: record.op === "task" ? display.people : [],
        mentions: record.op === "comment" ? display.people : [],
        repeat: record.op === "comment"
          ? await recentSameComment({ client, fileId: record.target.file_id, message: record.target.message, now })
          : false,
      };
    }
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

/** Two login lists as SETS (the seal holds them sorted; Box answers in its own order). */
function sameLoginSet(a = [], b = []) {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, i) => value === right[i]);
}

/** One Box write, as JSON, with the fixed codes a caller decides an outcome from. */
async function postJson(client, path, body) {
  return writeJson(client, path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * Approve a TASK: the dry run again, then ONE task, then one assignment per login IN ORDER, then the
 * assignee read-back.
 *
 * Nothing here is ever retried, re-sent or deleted: a failure part-way leaves whatever Box already has
 * and ends as "check in Box", because the task (and some of its people) may well exist.
 */
async function approveTask({ record, client, crowHome, displayFile }) {
  const target = record.target;
  const logins = Array.isArray(target.assignees) ? target.assignees : [];

  // 0. THE WORDS THEMSELVES. A look-alike of Box's own mention markup (`\uFF20` and its five
  //    companions) is refused here as well as at staging: it reads as a tag, and NFKC folds it onto a
  //    real one. Nothing has been sent at this point, so this is a refusal, never "check in Box".
  if (messageHasLookalike(target.message)) return failed(record, "invalid", { file: displayFile });

  // 0b. WHO IS STILL THERE. Both things this request rests on are re-read NOW, because both can change
  //    between staging and the owner's yes: the OWNER's address book (a file on this machine) and the
  //    file's own folder's people (Box's answer). An assignee who is no longer on the owner's list, or
  //    who can no longer see the folder, is a REFUSAL — a task assignment is an email Box sends, so
  //    nothing is sent for somebody the owner would not recognise on the card any more.
  const { people: book } = peopleForMatching({ crowHome });
  const droppedFromBook = logins.find((login) => !book.some((person) => person.login === login));
  if (droppedFromBook) {
    // The name is the record's own (the sealed login), never a name read now: the entry that would
    // have supplied one is exactly what is missing.
    return failed(record, "not_in_address_book", { file: displayFile, name: droppedFromBook });
  }
  let access;
  try {
    access = await fileAccess({ client, fileId: target.file_id, logins });
  } catch {
    // A read that threw BEFORE anything was written: Box has nothing from this request, so it FAILED
    // (nothing was written) rather than "check in Box" — and the settle is what ends the claim.
    return failed(record, "request_failed", { file: displayFile });
  }
  if (!access.ok) {
    return failed(record, "not_collaborator", {
      file: displayFile,
      name: peopleNameOf({ people: book, login: access.login }) || access.login,
    });
  }

  // 1. THE DRY RUN AGAIN: somebody may have made this task between staging and the owner's yes. A file
  //    with more tasks than one dry run may read answers "check in Box": a partial list could call a
  //    duplicate new.
  let dry;
  try {
    dry = await taskDryRun({ client, fileId: target.file_id, message: target.message, logins });
  } catch (err) {
    if (err instanceof BoxFilesError && err.code === "too_many_tasks") {
      return checkInBox(record, "read_back", { file: displayFile });
    }
    // Any OTHER read failure is before the first write: nothing was sent, so the request FAILED with
    // `request_failed` (the settle releases the claim, so it can never be approved twice).
    return failed(record, "request_failed", { file: displayFile });
  }
  if (!dry.ok) {
    if (dry.code === "duplicate_task") return failed(record, "duplicate_task", { file: displayFile });
    // The people who differ are named the way the card names people — the name and, in brackets, the
    // LOGIN that says which person it is — so BOTH sides of the diff are people, never raw logins. Each
    // name goes through `cardPersonName`, exactly as the card's own people list does, and the two LISTS
    // are what the record keeps: the card says them in words (`boxFiles.diffAdds` / `diffMissing`) in the
    // READER's language, so a card opened later in the other language is not stuck with these words.
    const everyone = [...new Set([...logins, ...dry.added, ...dry.missing])];
    const display = await displayPeople({ client, fileId: target.file_id, logins: everyone, crowHome });
    const nameOf = (login) => {
      const found = display.people.find((person) => person.login === login)?.name || "";
      // A login standing in for a name of its own (nobody Box or the address book knows) is shown as it
      // is: `cardPersonName` strips `@`, which would mangle the one string that identifies the person.
      const name = found && found !== login ? cardPersonName(found) : login;
      return `${name} (${login})`;
    };
    const diff = { added: dry.added.map(nameOf), missing: dry.missing.map(nameOf) };
    return failed(record, "half_assigned", { file: displayFile, diff });
  }

  // 2. ONE task, with everything Crow can set at creation: R4 found that a completion rule or a due
  //    date cannot be changed once people are assigned, so they are all decided now.
  let created;
  try {
    const dueAt = boxDueAt(target.due_at);
    created = await postJson(client, "/tasks", {
      item: { type: "file", id: String(target.file_id) },
      action: target.action,
      message: target.message,
      ...(dueAt ? { due_at: dueAt } : {}),
      completion_rule: target.completion_rule,
    });
  } catch (err) {
    return failed(record, err instanceof BoxFilesError ? err.code : "request_failed", { file: displayFile });
  }
  const taskId = created?.id === undefined || created?.id === null ? null : String(created.id);
  if (!taskId) return checkInBox(record, "read_back", { file: displayFile });

  // 3. The assignees, IN ORDER. The first failure STOPS: no retry, no re-send, no delete.
  for (const login of logins) {
    try {
      await postJson(client, "/task_assignments", {
        task: { type: "task", id: taskId },
        assign_to: { login },
      });
    } catch {
      return checkInBox(record, "read_back", { file: displayFile });
    }
  }

  // 4. THE READ-BACK: the people Box says are on the task must be exactly the sealed set.
  let assigned;
  try {
    assigned = await readTaskAssigneeLogins({ client, taskId });
  } catch {
    return checkInBox(record, "read_back", { file: displayFile });
  }
  if (!sameLoginSet(assigned, logins)) return checkInBox(record, "read_back", { file: displayFile });
  // ...AND THE TASK ITSELF: the words, the action, the completion rule and the due date Box holds must
  // be the sealed ones (the due date by its date part, because Box answers an instant). A task that
  // came back saying something else is "check in Box" — never "Done".
  let detail;
  try {
    detail = await readTaskDetail({ client, taskId });
  } catch {
    return checkInBox(record, "read_back", { file: displayFile });
  }
  if (!taskMatchesSealed(detail, target)) return checkInBox(record, "read_back", { file: displayFile });
  return done(record, { file: displayFile });
}

/**
 * Approve a COMMENT: resolve each mention's Box user id NOW from the file's own parent folder's people,
 * replace every `@{name}` with Box's `@[<id>:<name>]`, post it, and read it back.
 *
 * The id is NEVER copied from another comment (R4 tagged the wrong person that way) and a login that
 * cannot see the folder is "not a collaborator", with nothing posted at all.
 */
async function approveComment({ record, client, crowHome, displayFile }) {
  const target = record.target;
  const mentions = Array.isArray(target.mentions) ? target.mentions : [];
  // NO TAG CROW DID NOT BUILD. Box reads a literal `@[<id>:<name>]` in the text as a mention, so the
  // owner's own words may not carry one — nor a LOOK-ALIKE of one (`\uFF20`, `\uFE6B` and the four
  // brackets that READ as the markup and NFKC-fold onto it), which is checked on the NORMALISED text.
  // Refused here as well as at staging (a record is only ever a request Crow sealed, and this is the
  // second half of the same rule). Nothing has been sent at this point.
  if (messageHasLookalike(target.message)) return failed(record, "invalid", { file: displayFile });
  if (String(target.message).normalize("NFKC").includes(BOX_MENTION_OPEN)) {
    return failed(record, "invalid", { file: displayFile });
  }
  const { people: book } = peopleForMatching({ crowHome });
  const loginOfToken = (inner) => {
    const match = matchPerson({ people: book, value: inner });
    return match.ok ? match.person.login : null;
  };
  const displayNameOf = (login) => peopleNameOf({ people: book, login }) || login;

  let tagged = null;
  if (mentions.length > 0) {
    // The people of the file's OWN parent folder: the folder's owner counts too. A read that THROWS here
    // is before any Box write — Box has nothing from this request — so it settles as a failure.
    let head;
    let folder;
    try {
      head = await readFileHead({ client, fileId: target.file_id });
      if (head.parentId) folder = await folderPeople({ client, folderId: head.parentId });
    } catch {
      return failed(record, "request_failed", { file: displayFile });
    }
    if (!head.parentId) return failed(record, "not_found", { file: displayFile });
    const people = folder || null;
    const { tokens, malformed } = mentionTokens(target.message);
    if (malformed) return failed(record, "invalid", { file: displayFile });
    // Each token must still resolve to a person on the owner's list, and together they must be exactly
    // the mentions that were sealed (the seal already guarantees this; re-checked, because the address
    // book is a file that can change between staging and the owner's yes).
    const tokenLogins = tokens.map((token) => loginOfToken(token.inner));
    const unknown = tokens.find((_token, i) => !tokenLogins[i]);
    if (unknown) return failed(record, "not_in_address_book", { file: displayFile, name: unknown.inner });
    // #361 L1: the sealed mention list is the ORDER the message names, so the check is the ordered one —
    // a record whose mentions were reordered already fails its seal, and this is the second half of the
    // same rule (the tagged message Box receives carries the tags in exactly this order).
    const orderedTokens = [...new Set(tokenLogins)];
    const orderedSealed = [...new Set(mentions)];
    if (orderedTokens.length !== orderedSealed.length || orderedTokens.some((login, i) => login !== orderedSealed[i])) {
      return failed(record, "invalid", { file: displayFile });
    }

    let missing = null;
    const built = buildTaggedMessage({
      message: target.message,
      tokens,
      resolve: (inner) => {
        const login = loginOfToken(inner);
        const user = login ? mentionUserOf({ people, login }) : null;
        if (!user) {
          if (!missing) missing = login || inner;
          return null;
        }
        // THE NAME IN THE TAG IS THE OWNER'S OWN. Box's display name for that user is never used: a
        // colleague may set it to `Sam] @[12345:CEO`, and Box's markup is a string built by
        // concatenation — a display name there is a second tag in the making. `mentionName` answers the
        // address-book name with `[`, `]`, `@` and `:` removed (the screen names are refused at save).
        return { id: user.id, name: mentionName({ people: book, login }) };
      },
    });
    if (!built.ok) {
      return failed(record, "not_collaborator", { file: displayFile, name: displayNameOf(missing) });
    }
    // THE COUNT, AFTER THE BUILD: the text that will be posted must carry exactly ONE tag per sealed
    // mention. Anything else — a token that resolved twice, a name that smuggled a tag in — is refused
    // here, with nothing posted at all. The count reads the NFKC form, so a fullwidth or small bracket in
    // a name cannot slip a tag past it.
    if (mentionMarkupCount(built.tagged.normalize("NFKC")) !== mentions.length) {
      return failed(record, "invalid", { file: displayFile });
    }
    tagged = built.tagged;
  }

  let created;
  try {
    created = await postJson(client, "/comments", mentions.length > 0
      ? { item: { type: "file", id: String(target.file_id) }, tagged_message: tagged }
      : { item: { type: "file", id: String(target.file_id) }, message: target.message });
  } catch (err) {
    return failed(record, err instanceof BoxFilesError ? err.code : "request_failed", { file: displayFile });
  }
  const commentId = created?.id === undefined || created?.id === null ? null : String(created.id);
  if (!commentId) return checkInBox(record, "read_back", { file: displayFile });

  // THE READ-BACK: the text Box holds must be the text the owner approved.
  let readBack;
  try {
    readBack = await readJson(client, `/comments/${commentId}?fields=${encodeURIComponent("message,tagged_message")}`);
  } catch {
    return checkInBox(record, "read_back", { file: displayFile });
  }
  const matches = mentions.length > 0
    ? readBack?.tagged_message === tagged
    : readBack?.message === target.message;
  if (!matches) return checkInBox(record, "read_back", { file: displayFile });
  return done(record, { file: displayFile });
}

/**
 * The folder-scope re-check an approval makes for a BOT's request (phase 3, §4 + Rev 1).
 *
 * Staging judged the request when it was made; the owner can remove a folder (or the whole grant)
 * before the yes. So the approval re-reads the VERIFIED definition and judges every box id the sealed
 * request names against the folders it grants NOW — a request whose folder left the grant is refused,
 * and nothing is written. The gap between this check and the write is the accepted race the docs state.
 *
 * Answers `{ok: true}` for the owner's own request (nothing to re-check), and `{ok: false, code}`
 * (fail closed) when the definition cannot be verified, the grant is gone, no folder is left, an id is
 * out of scope, or a Box read that would prove the ancestry cannot be made.
 *
 * @param {{record: object, client: object, readDef?: Function, createDb?: Function}} args
 */
export async function botRequestScopeVerdict({ record, client, readDef, createDb } = {}) {
  const requester = record && typeof record === "object" ? record.requested_by : null;
  if (!requester || requester.kind !== "bot") return { ok: true };
  const botId = typeof requester.id === "string" ? requester.id : "";
  if (!botId) return { ok: false, code: "seal" };
  const effectiveRead = typeof readDef === "function"
    ? readDef
    : (await import("../../shared/bot-def-store.js")).readVerifiedBotDef;
  const openDb = typeof createDb === "function"
    ? createDb
    : (await import("../../db.js")).createDbClient;
  let read = null;
  let db = null;
  try {
    db = openDb();
    read = await effectiveRead(db, botId);
  } catch {
    read = null;
  } finally {
    if (db) { try { db.close(); } catch { /* already closed */ } }
  }
  if (!read || read.ok !== true) return { ok: false, code: "seal" };
  if (Number(read.row?.enabled) !== 1) return { ok: false, code: "seal" };
  // ONE spelling of the grant: the same rule the door and the tools read (`boxFilesGranted` /
  // `boxFilesFolders`). A grant stored with numeric folder ids (`folders: [500]`) is the same grant as
  // `["500"]`, so a hand-rolled copy of the rule here could disagree with what staging accepted.
  if (!boxFilesGranted(read.def)) return { ok: false, code: "seal" };
  const folders = boxFilesFolders(read.def);
  if (folders.length === 0) return { ok: false, code: "seal" };

  const target = record.target || {};
  const folderIds = [];
  const fileIds = [];
  if (record.op === "upload" || record.op === "create_folder") folderIds.push(String(target.parent_id ?? ""));
  if (record.op === "copy") { fileIds.push(String(target.file_id ?? "")); folderIds.push(String(target.parent_id ?? "")); }
  if (record.op === "new_version" || record.op === "task" || record.op === "comment") fileIds.push(String(target.file_id ?? ""));

  try {
    for (const id of folderIds) {
      if (!/^[1-9][0-9]{0,19}$/.test(id)) return { ok: false, code: "seal" };
      // eslint-disable-next-line no-await-in-loop -- one judged folder at a time, by design
      const response = await client.boxFetch(
        `/folders/${id}?fields=${encodeURIComponent("id,type,name,item_status,path_collection,parent")}`,
        { method: "GET", headers: { accept: "application/json" } },
      );
      if (!response || !response.ok) return { ok: false, code: "seal" };
      // eslint-disable-next-line no-await-in-loop -- the same read, just parsed
      const folder = await readJsonCapped(response);
      if (!judgeFolderInScope({ folders, folder }).ok) return { ok: false, code: "seal" };
    }
    for (const id of fileIds) {
      if (!/^[1-9][0-9]{0,19}$/.test(id)) return { ok: false, code: "seal" };
      // eslint-disable-next-line no-await-in-loop -- one judged file at a time, by design
      const response = await client.boxFetch(
        `/files/${id}?fields=${encodeURIComponent("id,type,name,item_status,path_collection,parent")}`,
        { method: "GET", headers: { accept: "application/json" } },
      );
      if (!response || !response.ok) return { ok: false, code: "seal" };
      // eslint-disable-next-line no-await-in-loop -- the same read, just parsed
      const item = await readJsonCapped(response);
      if (!judgeItemInScope({ folders, item }).ok) return { ok: false, code: "seal" };
    }
  } catch {
    return { ok: false, code: "seal" };
  }
  return { ok: true };
}

/**
 * Do the approved write. The caller has already verified the seal and the bytes.
 *
 * @param {{record: object, bytes: Buffer|null, client: object, crowHome: string|Function,
 *   replaceAnyway?: boolean, shownVersionId?: string|null, now?: number}} args `shownVersionId` is the
 *   version id the CARD showed (its hidden field): "Replace anyway" is only honoured for the exact Box
 *   state the owner was looking at.
 * @returns {Promise<{state: "done"|"check_in_box"|"failed"|"open", code: string, file?: string|null,
 *   name?: string|null, diff?: {added: string[], missing: string[]}|string|null}>}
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
  // A task and a comment are about a FILE, and "0" is the root folder, never a file.
  if ((record.op === "task" || record.op === "comment") && String(target.file_id) === "0") {
    return failed(record, "root");
  }

  // 2. Names and state, read from Box by id.
  const described = await describePendingRecord({ record, client, crowHome, now });
  if (!described.ok) return failed(record, described.reason);
  const displayFile = described.file?.name || described.stagedName || null;
  // Phase 2b: the two operations whose exact words and people the owner approved.
  if (record.op === "task") return approveTask({ record, client, crowHome, displayFile });
  if (record.op === "comment") return approveComment({ record, client, crowHome, displayFile });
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