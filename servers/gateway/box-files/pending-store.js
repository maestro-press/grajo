/**
 * Box files, phase 2a: a Box write an AI turn asked for, STAGED and sealed.
 *
 * Nothing a tool call asks for is ever written to Box. It is staged here, and the owner approves it on
 * `/dashboard/box-files/pending`. The staging record and the bytes live in
 * `<CROW_HOME>/secrets/box-files-pending/<id>.json` + `<id>.bin` — NEVER in `crow.db`, which is
 * bot-writable: `seal` is what says which operation the owner is approving, and a bot that could
 * rewrite it could rewrite the approval.
 *
 * THE RECORD. `{v, id, op, created_at, requested_by: {kind, label}, target}` plus `seal`, and two
 * UNSEALED status fields (`state`, `result`) that are display only — never authority: the approval acts
 * on the sealed request and on the re-hashed bytes, so a doctored `state` can lie about an outcome but
 * cannot cause a write. Tier A, stated once: `state`/`settled_at` sit outside the MAC and there is no
 * spent-id ledger, so restoring an old OPEN copy of a record would re-arm it — only the gateway's own
 * user can write `secrets/`, and that is the boundary.
 *
 *   op            target
 *   upload        {parent_id, name, sha256, size}
 *   new_version   {file_id, sha256, size, expected_version_id|null}
 *   create_folder {parent_id, name}
 *   copy          {file_id, parent_id, name|null}
 *   task          {file_id, action, message, due_at|null, completion_rule, assignees: [login…]}
 *   comment       {file_id, message, mentions: [login…]}
 *
 * The last two are phase 2b's: a task or a comment the AI asked for is sealed over EXACTLY the words it
 * will send and the PEOPLE it names (the address book's logins, sorted so one set has one seal), and it
 * holds no bytes (`sha256`/`size` appear only on the two byte operations). A comment's message carries
 * the AI's own `@{name}` tokens; the logins they resolve to are the sealed `mentions`, so Approve can
 * never tag somebody the owner did not see on the card.
 *
 * `new_version`'s `expected_version_id` is sealed when the request is STAGED, from the version Crow
 * last saw in its seen ledger and from nothing else: with NO entry for that file the sealed value is
 * NULL and Box is never read. A null — or a current id at approval time that is not the sealed one —
 * is an "unrecorded change" the owner is told about, never a silent overwrite: plain Approve is
 * refused, and only "Replace anyway", bound to the version id the CARD showed, writes.
 *
 * THE SEAL is `macToken("box:pending", canonicalSealText(record))` — an `h1.` value from
 * `servers/shared/token-mac.js`, under `<CROW_HOME>/secrets/token-hmac.key`, the one key a bot cannot
 * read. The canonical text is built from the record's own fields in a fixed order, so one changed
 * value (or a removed one) is a refusal. The bytes are covered too: `sha256` is sealed, and the reader
 * re-hashes the `.bin` against it, which is what makes "approve acts on exactly the sealed bytes" true.
 *
 * CAPS. At most `BOX_PENDING_MAX_OPEN` requests wait at once, and at most `BOX_PENDING_MAX_BYTES` of
 * bytes in total; over either, staging refuses with one fixed code (`caps` / `caps_bytes`). A bot's own
 * requests stop at `BOX_PENDING_MAX_OPEN_PER_BOT` (`caps_bot`), and all bots TOGETHER at
 * `BOX_PENDING_MAX_OPEN_BOTS` (`caps`) and `BOX_PENDING_MAX_BYTES_BOTS` (`caps_bytes`) — the owner always
 * keeps five of the twenty review slots and at least 250 MB of the 500 MB. A
 * request older than `BOX_PENDING_TTL_MS` is SWEPT: its `.bin` is removed and it reads as `expired` —
 * and `readPendingWrite` refuses an open request past that age itself, so a sweep that has not run yet
 * cannot make a week-old request approvable.
 *
 * STAGING IS SERIALIZED. The caps are read AND written inside one `withSecretsFileLock` on the pending
 * directory (which also queues this process's own callers), so twenty-five simultaneous stagings
 * cannot all see the last free slot. The same sweep removes orphan litter (a `.bin`/`.claim`/`.tmp`
 * with no record) once it is old enough that no staging can still be writing it.
 *
 * ONE APPROVAL PER REQUEST. An approval CLAIMS the record first (`claimPendingRecord`): an in-process
 * map plus a `<id>.claim` marker created `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600, BEFORE any Box call. A
 * second approve or a discard while claimed is refused in fixed words (`BOX_PENDING_CLAIM_REFUSED_TEXT`),
 * settle only lands from the claim that holds the marker, and a settle that could not be written KEEPS
 * the claim — the request can never be approved again, which is the safe side of a half-done approval.
 * `discardPendingRecord` takes that same marker itself, `O_EXCL`, before it unlinks anything, so a
 * discard can never race an approval into a claim on a record it has just deleted.
 *
 * A CLAIM LEFT BY A PROCESS THAT IS GONE IS RECOVERED. The marker records its HOLDER — `pid` plus the
 * process start time from `/proc/<pid>/stat` field 22, the pair `servers/shared/secrets-file-lock.js`
 * judges a stale lock by, so a recycled pid is not that holder. A holder that is still running is
 * NEVER touched (no age rule: an approval may take minutes). One that is not — the gateway restarted,
 * or was killed between its Box call and its settle — is settled `check_in_box`, because its write MAY
 * have landed and "failed" would say nothing was written, and the claim is released
 * (`recoverPendingClaim`, run by the sweep and when the card is opened). A marker with no holder
 * recorded in it is never judged gone: nothing is known about it, so it stays held.
 *
 * IDEMPOTENT. The same op + target + sha256 as an open request answers the existing id and rings no
 * second bell.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { withSecretsFileLock } from "../../shared/secrets-file-lock.js";
import { macToken, verifyMacValue } from "../../shared/token-mac.js";
import { t } from "../dashboard/shared/i18n.js";
import { ensureBoxFilesSecretsDir } from "./secrets.js";
import { seenVersionOf } from "./seen.js";
import {
  BOX_COMMENT_MENTIONS_MAX, BOX_COMMENT_MESSAGE_MAX, BOX_TASK_ACTIONS, BOX_TASK_ASSIGNEES_MAX,
  BOX_TASK_MESSAGE_MAX, BOX_TASK_RULES, dueDateOf, messageOf,
} from "./tasks.js";
import { normalLogin } from "./people.js";
import {
  ensureTrustedDir, readSecretBytes, readSecretJson, removeSecretFile, trustedDir, writeSecretFileAtomic,
} from "./host-file.js";

/** The family domain of a staged Box write's seal. */
export const BOX_PENDING_FAMILY = "box:pending";
/** The directory inside `<CROW_HOME>/secrets`. */
export const BOX_PENDING_DIR = "box-files-pending";
/** How many requests may wait for approval at once. */
export const BOX_PENDING_MAX_OPEN = 20;
/** How many bytes may be waiting in total. */
export const BOX_PENDING_MAX_BYTES = 500 * 1024 * 1024;
/** The largest single upload this phase accepts (decoded). */
export const BOX_PENDING_MAX_ITEM_BYTES = 50 * 1024 * 1024;
/** A request older than this is expired by the sweep. */
export const BOX_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * A record is a few hundred bytes — except a phase-2b comment, whose sealed message may be 10,000
 * characters (up to 40 KB of UTF-8 once JSON-escaped). Anything larger than this is not one.
 */
export const BOX_PENDING_MAX_RECORD_BYTES = 256 * 1024;
/**
 * An orphan `.bin`/`.tmp`/`.claim` is removed only once it is this old: a staging writes its bytes
 * BEFORE the record, so a young `.bin` with no record is a staging in flight, not litter.
 */
export const BOX_PENDING_ORPHAN_MIN_AGE_MS = 60 * 1000;
/**
 * The one fixed sentence a second approve (or a discard) gets while a request is CLAIMED. A claim is
 * what makes an approval SINGLE USE: the record is claimed before the first Box call, so two clicks
 * can never both write. The card renders `BOX_PENDING_CLAIM_REFUSED_KEY` in the owner's language; this
 * constant is that sentence in English, for every other caller and log line.
 */
export const BOX_PENDING_CLAIM_REFUSED_KEY = "boxFiles.claimRefused";
export const BOX_PENDING_CLAIM_REFUSED_TEXT = t(BOX_PENDING_CLAIM_REFUSED_KEY, "en");
/** The operations a request may carry. */
export const BOX_PENDING_OPS = Object.freeze([
  "upload", "new_version", "create_folder", "copy", "task", "comment",
]);

/**
 * WHO a request is from (phase 3, §4 + Rev 1). A closed allow-list: the owner's own chat and tools, or
 * a BOT. The `id` is the bot's id from its verified actor and is sealed WITH the request, so a bot is
 * never handed the owner's request id nor another bot's, and the staging dedupe is keyed on the
 * requester too. The bot's NAME is never stored — the card reads it from the verified definition.
 */
export const BOX_PENDING_REQUESTER_KINDS = Object.freeze(["owner", "bot"]);
/** How many requests ONE BOT may have waiting at once (the owner's shared cap is still 20). */
export const BOX_PENDING_MAX_OPEN_PER_BOT = 5;
/**
 * How many requests ALL BOTS TOGETHER may have waiting at once. The owner always keeps five of
 * `BOX_PENDING_MAX_OPEN`: however many bots are granted Box, their proposals can never take the last
 * review slots, so the owner's own request is always stagable. A bot refused here gets the tool's
 * existing `caps` sentence (AI-facing text only — the owner sees no new words).
 */
export const BOX_PENDING_MAX_OPEN_BOTS = BOX_PENDING_MAX_OPEN - 5;
/**
 * How many bytes ALL BOTS TOGETHER may have waiting. Half of `BOX_PENDING_MAX_BYTES`, so the owner always
 * keeps 250 MB of the pending folder for their own requests however much the bots stage (the count cap's
 * own rule, in bytes). A bot refused here gets the tool's existing `caps_bytes` sentence.
 */
export const BOX_PENDING_MAX_BYTES_BOTS = 250 * 1024 * 1024;
/** A bot id as the definition carries it (the same shape the bot store accepts). */
const BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;
/** The request states. `open` is the only one that can be approved. */
export const BOX_PENDING_STATES = Object.freeze(["open", "done", "check_in_box", "failed", "expired", "discarded"]);
/** The one grouped bell's key (and the notification row's `source`). */
export const BOX_PENDING_GROUP_KEY = "box-files:pending";
/** Where the bell opens. */
export const BOX_PENDING_REVIEW_PATH = "/dashboard/box-files/pending";

/**
 * How the people who differ on a "half-assigned" refusal are carried: the two LISTS the card says in
 * words (`boxFiles.diffAdds` / `boxFiles.diffMissing`), one display name (`Name (login)`) per entry. The
 * caps are generous next to the 200 people an address book may hold and never truncate a real refusal;
 * they only keep a doctored record from being an unbounded page. A record a build before round 3 wrote
 * carries the finished line as one string, which is read as it is and shown in the language it was made in.
 */
export const BOX_PENDING_DIFF_MAX = 200;
export const BOX_PENDING_DIFF_NAME_MAX = 300;

/** One side of a diff: the strings of a list, capped (never a number, an object or a nested list). */
function diffNames(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => typeof entry === "string")
    .slice(0, BOX_PENDING_DIFF_MAX)
    .map((entry) => entry.slice(0, BOX_PENDING_DIFF_NAME_MAX));
}

/** A stored `result.diff`, as this module reads it: the two lists, or an older build's one string. */
function pendingDiffShape(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { added: diffNames(value.added), missing: diffNames(value.missing) };
  }
  return null;
}

/**
 * The grouped bell for the review page, as i18n keys. A notification row holds ONE string, so the
 * language is decided when the bell is CREATED (`boxPendingBellCopy`), from the owner's own setting —
 * see `ownerLanguage` in `../../shared/notifications.js`. The group key and the action URL are the ones
 * this bell has always carried.
 */
export const BOX_PENDING_BELL = Object.freeze({
  titleKey: "boxFiles.bell.pendingTitle",
  bodyKey: "boxFiles.bell.pendingBody",
  groupKey: BOX_PENDING_GROUP_KEY,
  actionUrl: BOX_PENDING_REVIEW_PATH,
});

/**
 * The approved words of the grouped bell, in `lang` (`es` or else `en`).
 * @param {"en"|"es"} [lang]
 * @returns {{title: string, body: string}}
 */
export function boxPendingBellCopy(lang) {
  const l = lang === "es" ? "es" : "en";
  return { title: t(BOX_PENDING_BELL.titleKey, l), body: t(BOX_PENDING_BELL.bodyKey, l) };
}

const ID_RE = /^[0-9a-f]{32}$/;
const BOX_ID_RE = /^[0-9]{1,20}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_NAME_CHARS = 255;
const iso = (now) => new Date(Number.isFinite(Number(now)) ? Number(now) : Date.now()).toISOString();

const homeOf = (crowHome) => (typeof crowHome === "function" ? crowHome() : crowHome) || resolveCrowHome();

/** `<CROW_HOME>/secrets/box-files-pending`. */
export function boxPendingDirPath(crowHome) {
  return join(String(homeOf(crowHome)), "secrets", BOX_PENDING_DIR);
}

/** The record of one staged request. An id that is not 32 lowercase hex builds NO path. */
export function boxPendingRecordPath(crowHome, id) {
  if (!ID_RE.test(String(id))) throw new Error("box-files: a pending id is 32 hex characters");
  return join(boxPendingDirPath(crowHome), `${id}.json`);
}

/** The staged bytes of one request. */
export function boxPendingBytesPath(crowHome, id) {
  if (!ID_RE.test(String(id))) throw new Error("box-files: a pending id is 32 hex characters");
  return join(boxPendingDirPath(crowHome), `${id}.bin`);
}

/**
 * The claim marker of one request (`<id>.claim`): the atomic "this approval is in flight" record.
 * A claim is a FILE, not a process-local flag, because two gateway processes share one home.
 */
export function boxPendingClaimPath(crowHome, id) {
  if (!ID_RE.test(String(id))) throw new Error("box-files: a pending id is 32 hex characters");
  return join(boxPendingDirPath(crowHome), `${id}.claim`);
}

/** A fresh request id: 128 random bits, hex. */
export function newBoxPendingId() {
  return randomBytes(16).toString("hex");
}

const boxId = (value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && BOX_ID_RE.test(value)) return value;
  return null;
};

/**
 * A list of address-book logins, in the seal's own order: trimmed, lower-cased, de-duplicated and
 * SORTED, so one set of people has exactly one seal (and idempotent staging can recognise it).
 *
 * A COMMENT's mention list is the exception, and it is why `ordered` exists (#361 L1): the mentions of
 * a comment are sealed IN THE ORDER THE MESSAGE NAMES THEM, because that order is what the tagged
 * message Box receives carries — `@{b} … @{a}` and `@{a} … @{b}` are two different comments. A task's
 * assignees stay a set (Box assigns them all the same way), so they stay sorted.
 */
const loginList = (value, max, { ordered = false } = {}) => {
  if (!Array.isArray(value)) return null;
  if (value.length > max) return null;
  const logins = [];
  for (const entry of value) {
    const login = normalLogin(entry);
    if (!login) return null;
    if (!logins.includes(login)) logins.push(login);
  }
  return ordered ? logins : logins.sort();
};

const nameOf = (value) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_NAME_CHARS) return null;
  if (trimmed.includes("\u0000")) return null;
  return value;
};

/**
 * One target, in this module's own shape and key order, from whatever a caller passed. The digest
 * fields are placeholders here (null); `canonicalPendingTarget` fills them from the BYTES, so a
 * caller's claim about a size or a hash is never stored.
 *
 * @throws {TypeError} for a target that is not one of the four shapes
 */
function pendingTargetShape(op, target) {
  if (!BOX_PENDING_OPS.includes(op)) throw new TypeError("box-files: unknown pending operation");
  if (!target || typeof target !== "object" || Array.isArray(target)) throw new TypeError("box-files: a pending target is required");
  if (op === "upload") {
    const parentId = boxId(target.parent_id);
    const name = nameOf(target.name);
    if (!parentId || !name) throw new TypeError("box-files: an upload needs a folder id and a name");
    return { parent_id: parentId, name, sha256: null, size: null };
  }
  if (op === "new_version") {
    const fileId = boxId(target.file_id);
    if (!fileId) throw new TypeError("box-files: a new version needs a file id");
    const expected = typeof target.expected_version_id === "string" && target.expected_version_id !== ""
      ? target.expected_version_id
      : null;
    return { file_id: fileId, sha256: null, size: null, expected_version_id: expected };
  }
  if (op === "create_folder") {
    const parentId = boxId(target.parent_id);
    const name = nameOf(target.name);
    if (!parentId || !name) throw new TypeError("box-files: a folder needs a parent id and a name");
    return { parent_id: parentId, name };
  }
  if (op === "task") {
    const fileId = boxId(target.file_id);
    const action = BOX_TASK_ACTIONS.includes(target.action) ? target.action : null;
    const message = messageOf(target.message, BOX_TASK_MESSAGE_MAX);
    const due = dueDateOf(target.due_at);
    if (!fileId || !action || !message || !due.ok) throw new TypeError("box-files: a task needs a file, an action and a message");
    const completionRule = target.completion_rule === undefined || target.completion_rule === null
      ? "all_assignees"
      : (BOX_TASK_RULES.includes(target.completion_rule) ? target.completion_rule : null);
    const assignees = loginList(target.assignees, BOX_TASK_ASSIGNEES_MAX);
    if (!completionRule || !assignees || assignees.length === 0) {
      throw new TypeError("box-files: a task needs a completion rule and 1 to 10 people");
    }
    return { file_id: fileId, action, message, due_at: due.value, completion_rule: completionRule, assignees };
  }
  if (op === "comment") {
    const fileId = boxId(target.file_id);
    const message = messageOf(target.message, BOX_COMMENT_MESSAGE_MAX);
    // #361 L1: the mention list keeps the ORDER it was resolved in (the message's own order).
    const mentions = loginList(target.mentions === undefined ? [] : target.mentions, BOX_COMMENT_MENTIONS_MAX, { ordered: true });
    if (!fileId || !message || !mentions) throw new TypeError("box-files: a comment needs a file, a message and its mentions");
    return { file_id: fileId, message, mentions };
  }
  const fileId = boxId(target.file_id);
  const parentId = boxId(target.parent_id);
  if (!fileId || !parentId) throw new TypeError("box-files: a copy needs a file id and a folder id");
  let name = null;
  if (target.name !== undefined && target.name !== null) {
    name = nameOf(target.name);
    if (!name) throw new TypeError("box-files: that copy name cannot be used");
  }
  return { file_id: fileId, parent_id: parentId, name };
}

/**
 * One target with its digests taken from the BYTES: the store's own `sha256` and `size`, never a
 * caller's claim.
 *
 * @throws {TypeError} for a target that is not one of the four shapes, or for a byte operation whose
 *         bytes are not a Buffer
 */
export function canonicalPendingTarget(op, target, bytes = null) {
  const shape = pendingTargetShape(op, target);
  if (op !== "upload" && op !== "new_version") return shape;
  if (!Buffer.isBuffer(bytes)) throw new TypeError("box-files: this operation needs its bytes");
  shape.sha256 = createHash("sha256").update(bytes).digest("hex");
  shape.size = bytes.length;
  return shape;
}

/**
 * One target's SEALED fields, in the seal's own fixed key order, read from whatever object is there.
 * Deliberately unvalidated: the seal is checked FIRST, so an edited operation, key or field changes the
 * text and is refused as a seal failure rather than being reinterpreted as some other request.
 */
function targetSealFields(op, target) {
  const t = target && typeof target === "object" && !Array.isArray(target) ? target : {};
  const value = (key) => (t[key] === undefined ? null : t[key]);
  if (op === "upload") {
    return { parent_id: value("parent_id"), name: value("name"), sha256: value("sha256"), size: value("size") };
  }
  if (op === "new_version") {
    return { file_id: value("file_id"), sha256: value("sha256"), size: value("size"), expected_version_id: value("expected_version_id") };
  }
  if (op === "create_folder") return { parent_id: value("parent_id"), name: value("name") };
  if (op === "task") {
    return {
      file_id: value("file_id"),
      action: value("action"),
      message: value("message"),
      due_at: value("due_at"),
      completion_rule: value("completion_rule"),
      assignees: Array.isArray(t.assignees) ? t.assignees : null,
    };
  }
  if (op === "comment") {
    return {
      file_id: value("file_id"),
      message: value("message"),
      mentions: Array.isArray(t.mentions) ? t.mentions : null,
    };
  }
  if (op === "copy") return { file_id: value("file_id"), parent_id: value("parent_id"), name: value("name") };
  // Not one of THIS MODULE'S operations: the whole target is sealed as it stands, so an edit is still
  // visible rather than being reinterpreted as some other request.
  return t;
}

/**
 * The exact text the seal is minted over: the request's sealed fields in a FIXED key order. The status
 * fields (`state`, `result`) are deliberately outside it — they are display, never authority — and so
 * is anything a writer added that this module does not read.
 */
export function canonicalPendingSealText(raw) {
  const requestedBy = raw && typeof raw.requested_by === "object" && raw.requested_by !== null ? raw.requested_by : {};
  return JSON.stringify({
    v: raw?.v === undefined ? null : raw.v,
    id: raw?.id === undefined ? null : raw.id,
    op: raw?.op === undefined ? null : raw.op,
    created_at: raw?.created_at === undefined ? null : raw.created_at,
    requested_by: {
      kind: requestedBy.kind === undefined ? null : requestedBy.kind,
      id: requestedBy.id === undefined ? null : requestedBy.id,
      label: requestedBy.label === undefined ? null : requestedBy.label,
    },
    // A bot's request is ALWAYS tainted (its words came from a turn that read outside content), and the
    // flag is inside the seal so the card cannot be shown a request that quietly lost it.
    tainted: raw?.tainted === true,
    target: targetSealFields(raw?.op, raw?.target),
  });
}

/**
 * Seal one staged request: `macToken("box:pending", canonicalPendingSealText(record))`.
 * @throws {Error} when this process has no usable key (nothing must be stored unsealed)
 */
export function sealPendingRecord(record, keyOpts = {}) {
  return macToken(BOX_PENDING_FAMILY, canonicalPendingSealText(record), keyOpts);
}

/** Does this document's seal verify under the key? Never throws. */
export function verifyPendingRecordSeal(raw, keyOpts = {}) {
  try {
    if (!raw || typeof raw.seal !== "string") return false;
    return verifyMacValue(BOX_PENDING_FAMILY, canonicalPendingSealText(raw), raw.seal, keyOpts).ok === true;
  } catch {
    return false;
  }
}

/** The record as this module's shape, or a reason it is not one. */
function toRecord(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { record: null, reason: "invalid" };
  // The version is carried VERBATIM into the seal text: a record edited to another version then fails
  // its seal instead of being read as some other shape. `readPendingWrite` refuses a version this
  // module does not write, after the seal has been checked.
  if (!Number.isInteger(Number(parsed.v))) return { record: null, reason: "invalid" };
  if (!ID_RE.test(String(parsed.id))) return { record: null, reason: "invalid" };
  if (!BOX_PENDING_OPS.includes(parsed.op)) return { record: null, reason: "invalid" };
  const createdAt = typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : NaN;
  if (!Number.isFinite(createdAt)) return { record: null, reason: "invalid" };
  if (!parsed.requested_by || typeof parsed.requested_by !== "object" || Array.isArray(parsed.requested_by)) {
    return { record: null, reason: "invalid" };
  }
  const kind = typeof parsed.requested_by.kind === "string" ? parsed.requested_by.kind : "";
  if (!BOX_PENDING_REQUESTER_KINDS.includes(kind)) return { record: null, reason: "invalid" };
  const rawId = parsed.requested_by.id;
  const requesterId = rawId === undefined || rawId === null ? null : (typeof rawId === "string" ? rawId : "");
  if (kind === "bot" && !(typeof requesterId === "string" && BOT_ID_RE.test(requesterId))) {
    return { record: null, reason: "invalid" };
  }
  if (kind === "owner" && requesterId !== null) return { record: null, reason: "invalid" };
  // The optional word beside the requester (phase 2a wrote "Box tools" for the owner's own mount). It is
  // sealed like every other field, and a BOT never carries one: a bot's name is read from its verified
  // definition when the card is drawn, never stored.
  const rawLabel = parsed.requested_by.label;
  const requesterLabel = rawLabel === undefined || rawLabel === null ? null : (typeof rawLabel === "string" ? rawLabel : null);
  if (rawLabel !== undefined && rawLabel !== null && requesterLabel === null) return { record: null, reason: "invalid" };
  if (kind === "bot" && requesterLabel !== null) return { record: null, reason: "invalid" };
  let target;
  try {
    target = pendingTargetShape(parsed.op, parsed.target);
  } catch {
    return { record: null, reason: "invalid" };
  }
  // The digests are the record's own: a record claiming a hash or a size that is not one is not a
  // record. (They are inside the seal, so an edited one is refused there too.)
  if (parsed.op === "upload" || parsed.op === "new_version") {
    if (!HEX64.test(String(parsed.target?.sha256))) return { record: null, reason: "invalid" };
    if (!Number.isSafeInteger(Number(parsed.target?.size)) || Number(parsed.target.size) < 0) {
      return { record: null, reason: "invalid" };
    }
    target.sha256 = String(parsed.target.sha256);
    target.size = Number(parsed.target.size);
  }
  const state = BOX_PENDING_STATES.includes(parsed.state) ? parsed.state : "open";
  const result = parsed.result && typeof parsed.result === "object" && !Array.isArray(parsed.result)
    ? {
      code: typeof parsed.result.code === "string" ? parsed.result.code : null,
      file: typeof parsed.result.file === "string" ? parsed.result.file : null,
      name: typeof parsed.result.name === "string" ? parsed.result.name : null,
      // The people who differ on a "half-assigned" refusal, as the card showed them. Display only, like
      // every other outcome field: it sits outside the seal and can lie, never act. This build writes
      // the two LISTS (`{added, missing}`), so the card can say them in the reader's language; a record
      // a build before it wrote carries the finished line as one string and is read as it is.
      diff: pendingDiffShape(parsed.result.diff),
    }
    : null;
  return {
    record: {
      v: Number(parsed.v),
      id: String(parsed.id),
      op: parsed.op,
      created_at: new Date(createdAt).toISOString(),
      requested_by: {
        kind,
        ...(requesterId === null ? {} : { id: requesterId }),
        ...(requesterLabel === null ? {} : { label: requesterLabel }),
      },
      tainted: parsed.tainted === true,
      target,
      seal: typeof parsed.seal === "string" ? parsed.seal : "",
      state,
      result,
      settled_at: typeof parsed.settled_at === "string" ? parsed.settled_at : null,
    },
    reason: null,
  };
}

/** The canonical document to write (snake_case, sealed fields then the status fields). */
function toDocument(record) {
  return {
    v: 1,
    id: record.id,
    op: record.op,
    created_at: record.created_at,
    requested_by: {
      kind: record.requested_by.kind,
      ...(record.requested_by.id === undefined || record.requested_by.id === null ? {} : { id: record.requested_by.id }),
      ...(typeof record.requested_by.label === "string" ? { label: record.requested_by.label } : {}),
    },
    tainted: record.tainted === true,
    target: record.target,
    seal: record.seal,
    state: record.state,
    result: record.result,
    settled_at: record.settled_at ?? null,
  };
}

/** One record file, parsed (no shape check, no seal check): `{doc, reason}`. */
function readRawPending({ crowHome, id } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { doc: null, reason: "no_home" };
  if (!ID_RE.test(String(id))) return { doc: null, reason: "not_found" };
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) return { doc: null, reason: dir.reason === "missing" ? "not_found" : "unsafe_dir" };
  const read = readSecretJson(boxPendingRecordPath(home, id), { maxBytes: BOX_PENDING_MAX_RECORD_BYTES });
  if (read.reason) return { doc: null, reason: read.reason === "missing" ? "not_found" : read.reason };
  return { doc: read.value, reason: null };
}

/** One record, as read (no seal check, no bytes): `{ok, record, reason}`. */
export function readPendingRecord({ crowHome, id } = {}) {
  const raw = readRawPending({ crowHome, id });
  if (!raw.doc) return { ok: false, record: null, reason: raw.reason };
  const { record, reason } = toRecord(raw.doc);
  if (!record) return { ok: false, record: null, reason };
  return { ok: true, record, reason: null };
}

/**
 * The whole approved thing: the document, its seal VERIFIED FIRST, and then the shape and the `.bin`,
 * re-hashed against the sealed `sha256`. `reason` is `not_found` | `unsafe_dir` | `unsafe_file` |
 * `too_large` | `invalid` | `seal` | `bytes` | `missing` (a request that needs bytes has none) |
 * `expired` (an OPEN request older than `BOX_PENDING_TTL_MS`, whether or not the sweep has run) |
 * `not_open` (the request is settled: done, check in Box, failed, expired or discarded).
 *
 * A SETTLED request returns before its `.bin` is even opened: a second approve that arrives after a
 * settle must never read bytes back into (or act on) a request whose outcome is already written.
 *
 * `now` is a seam: the expiry is judged against the caller's clock, never only the sweep's.
 */
export function readPendingWrite({ crowHome, id, now } = {}) {
  const home = homeOf(crowHome);
  const raw = readRawPending({ crowHome: home, id });
  if (!raw.doc) return { ok: false, record: null, bytes: null, reason: raw.reason };
  // THE SEAL FIRST: an edited version, operation, id or field of the request is a seal refusal, never a
  // quietly reinterpreted request.
  if (!verifyPendingRecordSeal(raw.doc, { crowHome: home })) {
    return { ok: false, record: null, bytes: null, reason: "seal" };
  }
  const { record, reason } = toRecord(raw.doc);
  if (!record) return { ok: false, record: null, bytes: null, reason: reason || "invalid" };
  if (record.v !== 1 || record.id !== String(id)) return { ok: false, record, bytes: null, reason: "invalid" };
  // ONLY AN OPEN REQUEST IS APPROVABLE, and the state is decided BEFORE the bytes are touched: a
  // settled request's `.bin` is already gone (or may be anything at all), and reading it here is how a
  // late second approve would turn a settled `done` into a "bytes"/"missing" failure.
  if (record.state !== "open") {
    return { ok: false, record, bytes: null, reason: record.state === "expired" ? "expired" : "not_open" };
  }
  // Nobody approves a week-old request: an OPEN record past the TTL reads as expired here, even when
  // the sweep that would have marked it has not run yet (the only state left here is `open`).
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const created = Date.parse(record.created_at);
  if (Number.isFinite(created) && at - created > BOX_PENDING_TTL_MS) {
    return { ok: false, record, bytes: null, reason: "expired" };
  }
  if (record.op !== "upload" && record.op !== "new_version") {
    return { ok: true, record, bytes: null, reason: null };
  }
  const bin = readSecretBytes(boxPendingBytesPath(home, id), { maxBytes: BOX_PENDING_MAX_ITEM_BYTES });
  if (bin.bytes === null) return { ok: false, record, bytes: null, reason: bin.reason === "missing" ? "missing" : bin.reason };
  const digest = createHash("sha256").update(bin.bytes).digest("hex");
  if (digest !== record.target.sha256 || bin.bytes.length !== record.target.size) {
    return { ok: false, record, bytes: null, reason: "bytes" };
  }
  return { ok: true, record, bytes: bin.bytes, reason: null };
}

/** Every record in the directory (open and settled), skipping any that cannot be read. */
export function listPendingRecords({ crowHome, now } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, records: [], reason: "no_home" };
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) {
    if (dir.reason === "missing") return { ok: true, records: [], reason: null };
    return { ok: false, records: [], reason: "unsafe_dir" };
  }
  sweepPendingRecords({ crowHome: home, now });
  let names = [];
  try {
    names = readdirSync(boxPendingDirPath(home));
  } catch {
    return { ok: false, records: [], reason: "unsafe_dir" };
  }
  const records = [];
  const skipped = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!ID_RE.test(id)) continue;
    const read = readPendingRecord({ crowHome: home, id });
    if (!read.ok) { skipped.push({ id, reason: read.reason }); continue; }
    records.push(read.record);
  }
  records.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || a.id.localeCompare(b.id));
  return { ok: true, records, skipped, reason: null };
}

/* -------------------------------------------------------------------------- caps */

/** The bytes one open record holds (0 for an operation that stages none). */
const heldBytes = (record) => (record.op === "upload" || record.op === "new_version" ? Number(record.target.size) || 0 : 0);

/**
 * THE SHARED BOT CAP, as one decision: how many requests ALL bots together may have waiting. The owner
 * always keeps five of `BOX_PENDING_MAX_OPEN`, so however many bots the owner grants Box, their
 * proposals can never take the last review slots. Answers the refusal to return, or null.
 *
 * @param {object[]} open the open records, as the staging lock just listed them
 * @param {string} kind the requester kind of THIS request
 * @param {number} maxOpenBots how many open requests bots together may hold
 * @returns {{ok: false, code: string}|null}
 */
function botQueueVerdict(open, kind, maxOpenBots) {
  if (kind !== "bot") return null;
  const byBots = open.filter((record) => record.requested_by.kind === "bot").length;
  return byBots >= maxOpenBots ? { ok: false, code: "caps" } : null;
}

/**
 * THE SHARED BOT BYTE CAP, the count cap's twin: how many BYTES all bots together may have waiting. The
 * owner always keeps the other half of `BOX_PENDING_MAX_BYTES` (250 MB), so however many bots are granted
 * Box, their staged bytes can never use up the owner's own room. Answers the tool's existing `caps_bytes`
 * refusal, or null.
 *
 * @param {object[]} open the open records, as the staging lock just listed them
 * @param {string} kind the requester kind of THIS request
 * @param {number} maxBytesBots how many bytes bots together may hold
 * @param {number} adding the bytes this request would add
 * @returns {{ok: false, code: string}|null}
 */
function botBytesVerdict(open, kind, maxBytesBots, adding) {
  if (kind !== "bot") return null;
  const byBots = open.reduce(
    (sum, record) => sum + (record.requested_by.kind === "bot" ? heldBytes(record) : 0),
    0,
  );
  return byBots + Number(adding || 0) > maxBytesBots ? { ok: false, code: "caps_bytes" } : null;
}

/* ------------------------------------------------------------------------- claim */

/**
 * The claim markers THIS process holds (`<home>\0<id>` → token). The marker FILE is the authority (two
 * gateway processes share one home); this map only saves a second request a file read.
 */
const claimedHere = new Map();
const claimKey = (home, id) => `${home}\0${id}`;

/** `/proc/<pid>/stat` field 22 (the process start time, in clock ticks since boot), or null. Read the
 *  way `secrets-file-lock.js` and `shared/bot-job-seal.js` read it: the `comm` field may hold spaces
 *  and parens, so the fields are counted after the LAST `)`. */
export function processStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
    const start = rest[19];
    return typeof start === "string" && /^\d{1,20}$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

/**
 * Is a process still the SAME process: the pid exists AND (when the marker recorded one) its `/proc`
 * start time is unchanged (a recycled pid is another process, not the claimer).
 */
function pidAlive(pid, start = null) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (err) { if (!err || err.code !== "EPERM") return false; }
  if (start === null) return true;
  return processStartTime(pid) === start;
}

/**
 * The claim marker on disk, as `{held, token, pid, start}`. A marker that cannot be read HOLDS (fail
 * closed) and carries no holder, so it is never judged stale.
 */
function readPendingClaim(home, id) {
  const read = readSecretJson(boxPendingClaimPath(home, id), { maxBytes: BOX_PENDING_MAX_RECORD_BYTES });
  if (read.reason === "missing") return { held: false, token: null, pid: null, start: null };
  if (read.reason) return { held: true, token: null, pid: null, start: null };
  const value = read.value && typeof read.value === "object" && !Array.isArray(read.value) ? read.value : null;
  const pid = value && Number.isSafeInteger(value.pid) && value.pid > 0 ? value.pid : null;
  const start = value && typeof value.start === "string" && /^\d{1,20}$/.test(value.start) ? value.start : null;
  return { held: true, token: value && typeof value.token === "string" ? value.token : null, pid, start };
}

/**
 * Is this claim's HOLDER gone? `false` whenever that cannot be ESTABLISHED — a marker with no recorded
 * holder is never judged stale (nothing else is known about it), so it stays held.
 */
function claimHolderGone(claim) {
  if (!claim.held || claim.pid === null) return false;
  return !pidAlive(claim.pid, claim.start);
}

/**
 * Create the claim marker: `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600, with the HOLDER recorded inside it (its
 * pid and its `/proc` start time), which is what lets a claim left by a process that is gone be
 * recovered later. Throws (`EEXIST` when another holder has it); a marker whose content could not be
 * written is removed again before it throws, so a marker is never left empty.
 */
function createClaimMarker(home, id, token) {
  const path = boxPendingClaimPath(home, id);
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, JSON.stringify({
      token, pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString(),
    }));
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch { /* closed */ }
    try { removeSecretFile(path); } catch { /* gone */ }
    throw err;
  }
  try { closeSync(fd); } catch { /* closed */ }
}

/** Is this request claimed right now, by this process or another? */
export function pendingClaimHeld({ crowHome, id } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return false;
  if (!ID_RE.test(String(id))) return false;
  return claimedHere.has(claimKey(home, String(id))) || readPendingClaim(home, String(id)).held;
}

/**
 * CLAIM one open request for a single approval. Answers `{ok, token, reason, message}`; `reason` is
 * `not_found` | `unsafe_dir` | `not_open` | `claimed` | `store`. The marker is created
 * `O_CREAT|O_EXCL|O_NOFOLLOW` at 0600 BEFORE any Box call, so a second approve (in this process or in
 * another gateway on the same home) is refused in fixed words instead of writing twice.
 */
export function claimPendingRecord({ crowHome, id } = {}) {
  const home = homeOf(crowHome);
  const refused = (reason) => ({
    ok: false,
    token: null,
    reason,
    ...(reason === "claimed" ? { message: BOX_PENDING_CLAIM_REFUSED_TEXT } : {}),
  });
  if (typeof home !== "string" || home === "") return refused("store");
  if (!ID_RE.test(String(id))) return refused("not_found");
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) return refused(dir.reason === "missing" ? "not_found" : "unsafe_dir");
  const recordId = String(id);
  if (claimedHere.has(claimKey(home, recordId))) return refused("claimed");
  const read = readPendingRecord({ crowHome: home, id: recordId });
  if (!read.ok) return refused(read.reason);
  if (read.record.state !== "open") return refused("not_open");
  // A marker another process (or a previous run that never settled) left is never taken back: an
  // approval is single use, and a claim kept after a failed settle is exactly what stops a second one
  // (a claim whose HOLDER is gone is recovered by `recoverPendingClaim`, not taken here).
  if (readPendingClaim(home, recordId).held) return refused("claimed");
  const token = randomBytes(16).toString("hex");
  try {
    createClaimMarker(home, recordId, token);
  } catch (err) {
    return refused(err && err.code === "EEXIST" ? "claimed" : "store");
  }
  claimedHere.set(claimKey(home, recordId), token);
  return { ok: true, token, reason: null };
}

/**
 * RECOVER a claim whose HOLDER IS GONE (the gateway restarted, or the process that claimed it died
 * between its Box call and its settle). The write it was making MAY have landed, so the record is
 * settled `check_in_box` — never `failed`, which would say nothing was written — and the claim is
 * released. Answers `{ok, recovered, state, reason}`.
 *
 * A LIVE holder's claim is never touched, and neither is a marker with no holder recorded in it (it
 * cannot be judged). A record that is no longer open only has its stale marker released: an outcome
 * already written is never rewritten here.
 */
export async function recoverPendingClaim({ crowHome, id, now } = {}) {
  const home = homeOf(crowHome);
  const answer = (extra) => ({ ok: false, recovered: false, state: null, reason: null, ...extra });
  if (typeof home !== "string" || home === "") return answer({ reason: "no_home" });
  if (!ID_RE.test(String(id))) return answer({ reason: "not_found" });
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) return answer({ reason: dir.reason === "missing" ? "not_found" : "unsafe_dir" });
  const recordId = String(id);
  // A claim THIS process holds is a live holder, whatever a file somewhere else says.
  if (claimedHere.has(claimKey(home, recordId))) return answer({ ok: true });
  const claim = readPendingClaim(home, recordId);
  if (!claim.held) return answer({ ok: true });
  if (!claimHolderGone(claim)) return answer({ ok: true });
  const read = readPendingRecord({ crowHome: home, id: recordId });
  if (!read.ok) {
    // Nothing to settle (no record, or one that cannot be read): the dead holder's marker still goes.
    clearPendingClaim(home, recordId, claim.token);
    return { ok: true, recovered: true, state: null, reason: read.reason };
  }
  if (read.record.state !== "open") {
    clearPendingClaim(home, recordId, claim.token);
    return { ok: true, recovered: true, state: read.record.state, reason: null };
  }
  const settled = await settlePendingRecord({
    crowHome: home, id: recordId, state: "check_in_box", code: "read_back", now, claim: claim.token,
  });
  // A settle that could not be written keeps the claim (fail closed), so the next sweep tries again.
  if (!settled.ok) return answer({ reason: settled.reason || "store" });
  return { ok: true, recovered: true, state: "check_in_box", reason: null };
}

/** Remove the marker only while it still carries `token`; never over another holder's claim. */
function clearPendingClaim(home, id, token) {
  if (typeof token !== "string" || token === "") return false;
  const onDisk = readPendingClaim(home, id);
  if (onDisk.held && onDisk.token !== token) return false;
  try {
    removeSecretFile(boxPendingClaimPath(home, id));
  } catch {
    return false;
  }
  claimedHere.delete(claimKey(home, id));
  return true;
}

/**
 * Release a claim: only its HOLDER may, and only while it is still the claim on disk. Answers whether
 * it was released. A release that cannot remove the marker leaves it held (fail closed).
 */
export function releasePendingClaim({ crowHome, id, token } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return false;
  if (!ID_RE.test(String(id))) return false;
  const recordId = String(id);
  const held = claimedHere.get(claimKey(home, recordId));
  if (held === undefined) return false;
  if (token !== undefined && token !== held) return false;
  return clearPendingClaim(home, recordId, held);
}

/* ----------------------------------------------------------------------- staging */

/**
 * The version Crow last SAW of one file (its seen ledger), or null. Deliberately NEVER reads Box: a
 * file the ledger has no entry for seals `expected_version_id: null`, which the approval card shows as
 * an unrecorded change that only "Replace anyway" can get past.
 */
function expectedVersionFor({ crowHome, fileId }) {
  return seenVersionOf({ crowHome, fileId });
}

/**
 * Stage one request. Answers `{ok: true, id, created}` or `{ok: false, code, message}` with a fixed
 * code: `caps` (too many requests), `caps_bytes` (too many bytes waiting), `target` (the request itself
 * is not one of the four shapes), `store` (the record could not be written) or `seal` (this process has
 * no key to seal with).
 *
 * The caps are read AND written inside one lock (`withSecretsFileLock`, which also serializes this
 * process's callers), so concurrent stagings cannot all see the last free slot.
 *
 * @param {object} args
 * @param {string|Function} args.crowHome
 * @param {"upload"|"new_version"|"create_folder"|"copy"} args.op
 * @param {object} args.target
 * @param {Buffer|null} [args.bytes]
 * @param {{kind: "owner"|"bot", id?: string|null}} args.requestedBy who asked (a bot's id is sealed)
 * @param {boolean} [args.tainted] a bot's request is always tainted (`true` is sealed; the tool sets it)
 * @param {number} [args.now]
 * @param {Function|null} [args.notify] the bell seam (`({id, op, groupKey, actionUrl}) => Promise`);
 *   `null` rings nothing (tests)
 * @param {{maxOpen?: number, maxBytes?: number, maxOpenPerBot?: number, maxOpenBots?: number,
 *   maxBytesBots?: number}} [args.caps] test seams; production uses the constants
 */
export async function stagePendingWrite({
  crowHome, op, target, bytes = null, requestedBy, now, notify, caps = {},
} = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, code: "store" };
  // WHO ASKED, before anything is sealed: a closed allow-list, and a bot always names itself.
  const kind = typeof requestedBy?.kind === "string" ? requestedBy.kind : "";
  const requesterId = requestedBy?.id === undefined || requestedBy?.id === null ? null : requestedBy.id;
  if (!BOX_PENDING_REQUESTER_KINDS.includes(kind)) return { ok: false, code: "target" };
  if (kind === "bot" && !(typeof requesterId === "string" && BOT_ID_RE.test(requesterId))) return { ok: false, code: "target" };
  if (kind === "owner" && requesterId !== null) return { ok: false, code: "target" };
  // The owner's own mount has always carried a word beside the requester ("Box tools"); a BOT never
  // does — its name is read from the verified definition when the card is drawn, never stored.
  const requesterLabel = kind === "owner" && typeof requestedBy?.label === "string" && requestedBy.label !== ""
    ? requestedBy.label
    : null;
  let canonical;
  try {
    // A new version is sealed against the version Crow last SAW of that file: recorded here, inside the
    // seal, so the approval card can tell the owner Box moved on since — and a later writer cannot
    // relax it. With NOTHING recorded the sealed value stays NULL (Box is never read here), which the
    // card shows as an unrecorded change: "Crow never saw this file" can never read as "nothing
    // changed", and only "Replace anyway", bound to the version id the card showed, can write.
    const requested = op === "new_version" && target && target.expected_version_id === undefined
      ? { ...target, expected_version_id: expectedVersionFor({ crowHome: home, fileId: target.file_id }) }
      : target;
    canonical = canonicalPendingTarget(op, requested, bytes);
  } catch {
    return { ok: false, code: "target" };
  }
  // Every bot request is TAINTED (Rev 1: its words came from a turn that read outside content); an
  // owner's own request never is, whatever a caller passes in.
  const isTainted = kind === "bot";
  const createdAt = iso(now);
  const maxOpen = Number.isFinite(Number(caps.maxOpen)) ? Number(caps.maxOpen) : BOX_PENDING_MAX_OPEN;
  const maxBytes = Number.isFinite(Number(caps.maxBytes)) ? Number(caps.maxBytes) : BOX_PENDING_MAX_BYTES;
  const maxPerBot = Number.isFinite(Number(caps.maxOpenPerBot)) ? Number(caps.maxOpenPerBot) : BOX_PENDING_MAX_OPEN_PER_BOT;
  const maxOpenBots = Number.isFinite(Number(caps.maxOpenBots)) ? Number(caps.maxOpenBots) : BOX_PENDING_MAX_OPEN_BOTS;
  const maxBytesBots = Number.isFinite(Number(caps.maxBytesBots)) ? Number(caps.maxBytesBots) : BOX_PENDING_MAX_BYTES_BOTS;

  // The directory: created at 0700 (and the secrets directory with it) on the first staging.
  try {
    ensureBoxFilesSecretsDir({ crowHome: home });
    ensureTrustedDir(boxPendingDirPath(home));
  } catch {
    return { ok: false, code: "store" };
  }

  let staged;
  try {
    staged = await withSecretsFileLock(boxPendingDirPath(home), async () => {
      const listed = listPendingRecords({ crowHome: home, now });
      if (!listed.ok) return { ok: false, code: "store" };
      const open = listed.records.filter((record) => record.state === "open");

      // Idempotent, WITHIN one requester: the same request (op + target + bytes) already waiting from
      // the SAME asker answers its own id. A bot is never handed the owner's request id, nor another
      // bot's (Rev 1: the dedupe is keyed on the requester too).
      const sameRequester = (record) => record.requested_by.kind === kind && (record.requested_by.id ?? null) === requesterId;
      const same = open.find((record) => sameRequester(record) && record.op === op && JSON.stringify(record.target) === JSON.stringify(canonical));
      if (same) return { ok: true, id: same.id, created: false };

      if (open.length >= maxOpen) return { ok: false, code: "caps" };
      // A BOT cannot fill the owner's queue: at most five open requests per bot, inside the shared cap.
      if (kind === "bot") {
        const mine = open.filter(sameRequester).length;
        if (mine >= maxPerBot) return { ok: false, code: "caps_bot" };
      }
      // ...and all bots TOGETHER stop at `maxOpenBots`, so five of the twenty slots are always the
      // owner's (the tool's existing `caps` refusal; no new copy for anyone).
      const crowded = botQueueVerdict(open, kind, maxOpenBots);
      if (crowded) return crowded;
      // ...and the same for BYTES: bots together stop at half the pending folder, so the owner always
      // keeps the other half (the tool's existing `caps_bytes` refusal; no new copy for anyone).
      const crowdedBytes = botBytesVerdict(open, kind, maxBytesBots, canonical.size);
      if (crowdedBytes) return crowdedBytes;
      const waiting = open.reduce((sum, record) => sum + heldBytes(record), 0);
      if (waiting + Number(canonical.size || 0) > maxBytes) return { ok: false, code: "caps_bytes" };

      const id = newBoxPendingId();
      const record = {
        v: 1,
        id,
        op,
        created_at: createdAt,
        requested_by: {
          kind,
          ...(requesterId === null ? {} : { id: requesterId }),
          ...(requesterLabel === null ? {} : { label: requesterLabel }),
        },
        tainted: isTainted,
        target: canonical,
        seal: "",
        state: "open",
        result: null,
        settled_at: null,
      };
      try {
        record.seal = sealPendingRecord(record, { crowHome: home });
      } catch {
        return { ok: false, code: "seal" };
      }
      const binPath = boxPendingBytesPath(home, id);
      const recordPath = boxPendingRecordPath(home, id);
      try {
        // The bytes first: a crash then leaves an orphan .bin, never a record pointing at nothing.
        if (Buffer.isBuffer(bytes)) writeSecretFileAtomic(binPath, bytes);
        writeSecretFileAtomic(recordPath, `${JSON.stringify(toDocument(record), null, 2)}\n`);
      } catch {
        try { removeSecretFile(recordPath); } catch { /* gone */ }
        try { removeSecretFile(binPath); } catch { /* gone */ }
        return { ok: false, code: "store" };
      }
      return { ok: true, id, created: true };
    });
  } catch {
    return { ok: false, code: "store" };
  }

  if (!staged.ok) return staged;
  // A request that was already waiting is not new: one bell per NEW request.
  if (staged.created !== false && notify !== null) {
    const ring = typeof notify === "function" ? notify : ringPendingBell;
    try {
      await ring({ id: staged.id, op, groupKey: BOX_PENDING_GROUP_KEY, actionUrl: BOX_PENDING_REVIEW_PATH, record: { id: staged.id, op } });
    } catch {
      // A bell that cannot be written never fails a staging: the request is on disk and the page lists it.
    }
  }
  return staged;
}

/**
 * Settle a request: record the outcome (`state`, a fixed `code` and the display fields the card's
 * sentence needs) and delete the staged bytes. A record that is not there answers `{ok:false}`.
 *
 * SETTLE ONLY FROM THE CLAIMED STATE: while a claim marker exists, only its holder (the `claim` token)
 * may settle. The claim is released only by a settle that was WRITTEN; a settle that could not be
 * written returns `store` and KEEPS the claim, so the request can never be approved again (the caller
 * logs it) instead of leaving a half-approved record another click could write.
 *
 * The outcome fields are NOT sealed: they are what the gateway observed, shown to the owner, and a
 * doctored one can only lie about a result — never cause a write. `diff` is a half-assigned refusal's
 * two lists of display names (`{added, missing}`), or a line a build before round 3 finished itself.
 */
export async function settlePendingRecord({
  crowHome, id, state, code = null, file = null, name = null, diff = null, now, claim = null,
} = {}) {
  const home = homeOf(crowHome);
  const read = readPendingRecord({ crowHome: home, id });
  if (!read.ok) return { ok: false, reason: read.reason };
  const recordId = String(id);
  const held = readPendingClaim(home, recordId);
  if (held.held && (typeof claim !== "string" || claim === "" || claim !== held.token)) {
    return { ok: false, reason: "claimed" };
  }
  const next = {
    ...read.record,
    state: BOX_PENDING_STATES.includes(state) ? state : "failed",
    result: { code: typeof code === "string" ? code : null, file: file ?? null, name: name ?? null, diff: diff ?? null },
    settled_at: iso(now),
  };
  try {
    ensureTrustedDir(boxPendingDirPath(home));
    writeSecretFileAtomic(boxPendingRecordPath(home, recordId), `${JSON.stringify(toDocument(next), null, 2)}\n`);
  } catch {
    // The claim STAYS: a record whose outcome could not be written must not be approvable again.
    return { ok: false, reason: "store" };
  }
  try { removeSecretFile(boxPendingBytesPath(home, recordId)); } catch { /* gone */ }
  // Only a WRITTEN outcome releases the claim.
  clearPendingClaim(home, recordId, claim !== null ? claim : held.token);
  return { ok: true, record: next, reason: null };
}

/**
 * Throw a request away: the record and its bytes. Refused while the request is CLAIMED — and the claim
 * is taken HERE FIRST, with the same `O_CREAT|O_EXCL|O_NOFOLLOW` an approval takes, BEFORE anything is
 * unlinked: between an "is it claimed?" read and the unlink an approve could otherwise claim a record
 * this call is about to delete, and then write Box for a request that no longer exists. The marker this
 * call takes is put back when it finishes, so a discard leaves no claim behind.
 */
export async function discardPendingRecord({ crowHome, id } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, removed: false, reason: "no_home" };
  if (!ID_RE.test(String(id))) return { ok: false, removed: false, reason: "not_found" };
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) return { ok: false, removed: false, reason: dir.reason === "missing" ? "not_found" : "unsafe_dir" };
  const recordId = String(id);
  const claimedRefusal = { ok: false, removed: false, reason: "claimed", message: BOX_PENDING_CLAIM_REFUSED_TEXT };
  // A request an approval is handling may not be thrown away underneath it.
  if (claimedHere.has(claimKey(home, recordId))) return claimedRefusal;
  const token = randomBytes(16).toString("hex");
  try {
    createClaimMarker(home, recordId, token);
  } catch (err) {
    if (err && err.code === "EEXIST") return claimedRefusal;
    return { ok: false, removed: false, reason: "store" };
  }
  try {
    let removed = false;
    try {
      removed = removeSecretFile(boxPendingRecordPath(home, recordId));
    } catch {
      return { ok: false, removed: false, reason: "store" };
    }
    try { removeSecretFile(boxPendingBytesPath(home, recordId)); } catch { /* gone */ }
    return { ok: true, removed, reason: null };
  } finally {
    clearPendingClaim(home, recordId, token);
  }
}

/**
 * Expire every OPEN request older than `BOX_PENDING_TTL_MS` (its bytes go and it reads as `expired`),
 * and REMOVE a settled one past the same age: the directory holds what is WAITING plus the recent
 * outcomes, never a growing archive. Answers the ids it expired.
 *
 * A CLAIMED request is left exactly as it is (an approval in flight owns it) — unless its HOLDER IS
 * GONE, in which case it is recovered here first (settled `check_in_box`, the claim released) and the
 * record is then handled as settled. The sweep also removes ORPHAN litter: a `.bin`, `.claim` or `.tmp`
 * file that names no record and is older than `BOX_PENDING_ORPHAN_MIN_AGE_MS` (a younger one is a
 * staging in flight, which writes its bytes first).
 */
export async function sweepPendingRecords({ crowHome, now } = {}) {
  const home = homeOf(crowHome);
  if (typeof home !== "string" || home === "") return { ok: false, expired: [], reason: "no_home" };
  const dir = trustedDir(boxPendingDirPath(home));
  if (!dir.dir) return { ok: dir.reason === "missing", expired: [], reason: dir.reason };
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const dirPath = boxPendingDirPath(home);
  let names = [];
  try {
    names = readdirSync(dirPath);
  } catch {
    return { ok: false, expired: [], reason: "unsafe_dir" };
  }
  const expired = [];
  const records = new Set();
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!ID_RE.test(id)) continue;
    records.add(id);
    const read = readPendingRecord({ crowHome: home, id });
    if (!read.ok) continue;
    // An approval in flight owns its record: neither expiry nor purge touches it. A claim whose HOLDER
    // IS GONE is recovered first (settled `check_in_box`, the claim released), so a gateway that died
    // mid-approval can never block its request forever — and a LIVE holder is left alone.
    if (readPendingClaim(home, id).held) {
      await recoverPendingClaim({ crowHome: home, id, now: at });
      continue;
    }
    const created = Date.parse(read.record.created_at);
    if (!Number.isFinite(created) || at - created <= BOX_PENDING_TTL_MS) continue;
    if (read.record.state === "open") {
      const settled = await settlePendingRecord({ crowHome: home, id, state: "expired", code: "expired", now: at });
      if (settled.ok) expired.push(id);
      continue;
    }
    // A settled request keeps its outcome for a week after it settled; then the record itself goes.
    const settledAt = Date.parse(read.record.settled_at || read.record.created_at);
    if (!Number.isFinite(settledAt) || at - settledAt <= BOX_PENDING_TTL_MS) continue;
    try { removeSecretFile(boxPendingRecordPath(home, id)); } catch { /* gone */ }
  }
  // Orphan litter: bytes, claim markers and temp files no record names, old enough that no staging can
  // still be writing them.
  for (const name of names) {
    if (name.endsWith(".json")) continue;
    const isTmp = name.endsWith(".tmp");
    const isLitter = name.endsWith(".bin") || name.endsWith(".claim");
    if (!isTmp && !isLitter) continue;
    if (isLitter) {
      const id = name.slice(0, name.lastIndexOf("."));
      if (!ID_RE.test(id) || records.has(id)) continue;
    }
    let stat;
    try {
      stat = lstatSync(join(dirPath, name));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (at - Number(stat.mtimeMs) <= BOX_PENDING_ORPHAN_MIN_AGE_MS) continue;
    try { removeSecretFile(join(dirPath, name)); } catch { /* gone */ }
  }
  return { ok: true, expired, reason: null };
}

/* --------------------------------------------------------------------------- bell */

/**
 * Ring the ONE grouped bell for the review page. `upsertGroupedNotification` keeps a single row per
 * group key while it is unread, so twenty staged requests are one bell whose count is twenty.
 *
 * The row's words are written in the OWNER'S LANGUAGE, read from the language setting as the bell is
 * created (a row holds one string, so a later language change cannot re-word it).
 *
 * @param {{record?: object, deliver?: Function, log?: object, db?: object, lang?: "en"|"es"}} item
 */
export async function ringPendingBell({ deliver, log = console, record, db: dbSeam = null, lang = null } = {}) {
  try {
    const { createDbClient } = await import("../../db.js");
    const { ownerLanguage, upsertGroupedNotification } = await import("../../shared/notifications.js");
    const db = dbSeam || createDbClient();
    try {
      const copy = boxPendingBellCopy(lang === null ? await ownerLanguage(db) : lang);
      await upsertGroupedNotification(db, {
        title: copy.title,
        body: copy.body,
        type: "attention",
        priority: "high",
        action_url: BOX_PENDING_BELL.actionUrl,
        groupKey: BOX_PENDING_BELL.groupKey,
        item: record ? { id: record.id, op: record.op } : null,
        ...(typeof deliver === "function" ? { deliver } : {}),
      });
      return true;
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  } catch (err) {
    log.warn(`[box-files] the approval bell could not be written (${(err && err.code) || "error"})`);
    return false;
  }
}

/** Default deliver for the bell seam (kept exported so a caller can pass it explicitly). */
export async function pendingBellDeliver(db, payload) {
  const { deliverNotification } = await import("../../shared/notifications.js");
  return deliverNotification(db, payload);
}