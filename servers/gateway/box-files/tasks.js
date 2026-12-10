/**
 * Box files, phase 2b: the Box reads that decide a TASK or a COMMENT — the dry run, the folder's
 * people, the mention tokens, and the repeat warning.
 *
 * Everything here is READ-ONLY. The two writers live in `./mcp.js` (which only STAGES) and
 * `./approve.js` (which acts on the sealed record after the owner says yes), and they share this file
 * so the dry run the tool performed and the dry run Approve performs are the same code: a duplicate
 * that appeared between staging and approval is found by exactly the rule that found it before.
 *
 * THE DRY RUN (tasks): a task is a duplicate when a task on the same file carries the same message
 * (trimmed) and the same SET of assignee logins — then nothing is staged. The same message with a
 * different set is "half-assigned", and the answer names the people who differ: `added` (asked for,
 * not on the existing task) and `missing` (on the existing task, not asked for). The file's tasks (and
 * every task's assignments) are read through EVERY page Box offers, and past `BOX_TASKS_READ_MAX` the
 * dry run is refused rather than answered from a partial list.
 *
 * WHO CAN SEE THE FILE (tasks and comments): every assignee and every mention must be on the file's OWN
 * parent folder — its collaborations plus the folder's owner — because an assignment or a mention is an
 * email Box sends. `fileAccess` makes that decision, and the staging dry run and the approval both call
 * it.
 *
 * THE MENTION (comments): the AI writes `@{name}` in the message and lists the names. Every token must
 * resolve through the owner's address book to exactly one login, every listed mention must appear
 * exactly once, and no other `@{…}` token may appear — a message whose tokens and mentions disagree is
 * refused while it is still only a staged request. At approval each login becomes a Box USER ID read
 * from the file's OWN parent folder's collaborations (the folder's owner counts too), never copied from
 * another comment: copying an id is how R4 tagged the wrong person.
 *
 * Box's own error text never leaves this file: a failure is a fixed `BoxFilesError` code.
 */
import { BoxFilesError } from "./client.js";
import { readJsonCapped } from "./read-json.js";
import { boxIdOf } from "./scope.js";

/** The longest task message, and the longest comment message (Box's own limits are generous). */
export const BOX_TASK_MESSAGE_MAX = 1000;
export const BOX_COMMENT_MESSAGE_MAX = 10000;
/** How many people one task or one comment may name. */
export const BOX_TASK_ASSIGNEES_MAX = 10;
export const BOX_COMMENT_MENTIONS_MAX = 10;
/** The task actions and completion rules Box accepts (nothing else is ever staged). */
export const BOX_TASK_ACTIONS = Object.freeze(["review", "complete"]);
export const BOX_TASK_RULES = Object.freeze(["all_assignees", "any_assignee"]);
/** How far back a comment with the same text counts as a repeat (a warning, never a refusal). */
export const BOX_COMMENT_REPEAT_MS = 7 * 24 * 60 * 60 * 1000;
/** How many tasks and comments one dry run reads (Box's own page size). */
const LIST_LIMIT = 100;
/**
 * How many entries ONE paged read may collect. A dry run over a file with more tasks than this cannot
 * be trusted — a duplicate sitting past the cap would read as "new" — so the read is REFUSED
 * (`too_many_tasks`) instead of answered with the part it happened to walk. Box's own lists are paged
 * at 100; this is the ceiling, not the page.
 */
export const BOX_TASKS_READ_MAX = 1000;

/**
 * The characters a message may NOT carry: everything in the control (`Cc`), format (`Cf` — the bidi
 * overrides, the zero-width marks, U+061C, U+00AD, U+FEFF and the tag block) and the line/paragraph
 * separator (`Zl`, `Zp`) classes. A message is the owner's words on a Box card: an invisible character
 * in it is never meant, and `\u202E` in a message is how text is made to READ as something it is not.
 * The only controls a message may carry are the two whitespace ones below — a newline and a tab.
 */
const MESSAGE_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/** The two control characters a message MAY carry (they are `Cc` too, so they are taken out first). */
const MESSAGE_ALLOWED_CONTROLS = /[\n\t]/g;

/**
 * The LOOK-ALIKES of Box's own mention markup: the fullwidth and small forms of `@`, `[` and `]`
 * (U+FF20, U+FF3B, U+FF3D, U+FE6B, U+FE47, U+FE48). They are not markup to Box, but they READ as it to
 * a person — and NFKC folds every one of them onto the real `@`, `[`, `]`, so a message carrying one
 * could become a mention tag on another system's reading. A message may carry none of them: refused
 * while it is still only a staged request, refused again at the owner's yes, and refused by the record's
 * own shape check in between.
 */
export const BOX_MESSAGE_LOOKALIKES = Object.freeze(["\uFF20", "\uFF3B", "\uFF3D", "\uFE6B", "\uFE47", "\uFE48"]);
const MESSAGE_LOOKALIKE = /[\uFF20\uFF3B\uFF3D\uFE6B\uFE47\uFE48]/u;

/** Does a message carry a look-alike of Box's mention markup? */
export function messageHasLookalike(value) {
  return MESSAGE_LOOKALIKE.test(asString(value));
}

/** Box's own mention markup opens with these two characters. */
export const BOX_MENTION_OPEN = "@[";

const asString = (value) => (typeof value === "string" ? value : "");
const loginOf = (value) => (typeof value === "string" ? value.trim().toLowerCase() : "");

/** How many mention tags a string carries (`@[` occurrences), for the post-build count. */
export function mentionMarkupCount(value) {
  return (asString(value).match(/@\[/g) || []).length;
}

/**
 * One message, trimmed, or null when it is not one (empty, too long, carrying a control, format or
 * line/paragraph character — a newline and a tab excepted — or carrying a look-alike of Box's mention
 * markup).
 */
export function messageOf(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (Array.from(trimmed).length > max) return null;
  if (MESSAGE_LOOKALIKE.test(trimmed)) return null;
  if (MESSAGE_FORBIDDEN.test(trimmed.replace(MESSAGE_ALLOWED_CONTROLS, ""))) return null;
  return trimmed;
}

const DUE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A due date as `YYYY-MM-DD`, or `null` when none was given. `{ok: false}` for a value that is not a
 * real calendar day (`2026-02-30` is refused rather than rolled forward to March).
 * @returns {{ok: boolean, value: string|null}}
 */
export function dueDateOf(value) {
  if (value === undefined || value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, value: null };
  const match = DUE_DATE_RE.exec(value.trim());
  if (!match) return { ok: false, value: null };
  const [, year, month, day] = match;
  const at = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (at.getUTCFullYear() !== Number(year) || at.getUTCMonth() !== Number(month) - 1 || at.getUTCDate() !== Number(day)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: `${year}-${month}-${day}` };
}

/** The value Box is sent for a sealed `YYYY-MM-DD`: the end of that day, UTC. */
export function boxDueAt(value) {
  const checked = dueDateOf(value);
  return checked.ok && checked.value ? `${checked.value}T23:59:59Z` : null;
}

/** One Box read, as JSON. A 404 is `not_found`; anything else is `request_failed`, and the page is
 *  byte-capped while it streams (`./read-json.js`), exactly like the mounts' own reads. */
async function readJson(client, path) {
  const response = await client.boxFetch(path, { method: "GET", headers: { accept: "application/json" } });
  if (!response || !response.ok) {
    throw new BoxFilesError(response && response.status === 404 ? "not_found" : "request_failed");
  }
  return readJsonCapped(response);
}

/**
 * One task's ITEM (its file) by id: `{ok: true, id, type}` or `{ok: false, code}`. Box answers a task
 * with the item it belongs to, and that answer is a MINI object (`id, type, etag, name, sha1,
 * file_version`) with NO `parent` and NO `path_collection` — so it can only NAME the file. The task's
 * own ancestry is therefore never judged here: the caller reads THAT file and judges it like every
 * other file-scoped tool (`judgeFile` in `./mcp.js`), which is also what keeps the trashed check
 * (`item_status` is part of that read). A task id says nothing about which folder its file lives in
 * (phase 3, lane B's Rev 1).
 */
export async function readTaskItem({ client, taskId } = {}) {
  const data = await readJson(client, `/tasks/${taskId}?fields=${encodeURIComponent("id,item")}`);
  const item = data && typeof data === "object" ? data.item : null;
  const itemId = item && typeof item === "object" ? boxIdOf(item.id) : "";
  if (!itemId) return { ok: false, code: "not_found" };
  return { ok: true, id: itemId, type: item.type === "folder" ? "folder" : "file" };
}

/** One person as Box describes them (`{id, login, name}`), or null when there is no usable id. */
function userOf(value) {
  if (!value || typeof value !== "object") return null;
  const id = value.id === undefined || value.id === null ? "" : String(value.id);
  if (!id) return null;
  return {
    id,
    login: loginOf(value.login),
    name: typeof value.name === "string" ? value.name.trim() : "",
  };
}

/**
 * The people who differ on a half-assigned refusal for the TOOL's own answer, as one line: `+` marks
 * somebody the request would add and `-` somebody the existing task has and the request does not.
 *
 * Tool text is English and this answer is read by an AI, never by the owner, so symbols are enough here
 * and no translation is needed. The CARD does not use this: its `{diff}` is the same two lists in WORDS
 * (`boxFiles.diffAdds` / `boxFiles.diffMissing`), built in `approve.js` in the reader's language.
 */
export function diffText({ added = [], missing = [], nameOf = (login) => login } = {}) {
  const parts = [];
  for (const login of added) parts.push(`+${nameOf(login)}`);
  for (const login of missing) parts.push(`-${nameOf(login)}`);
  return parts.join(", ");
}

/* ------------------------------------------------------------------------ tasks */

/** One task, in the shape the dry run compares. */
const taskOf = (entry) => ({
  id: entry?.id === undefined || entry?.id === null ? null : String(entry.id),
  action: typeof entry?.action === "string" ? entry.action : null,
  message: typeof entry?.message === "string" ? entry.message : "",
  completion_rule: typeof entry?.completion_rule === "string" ? entry.completion_rule : null,
  due_at: typeof entry?.due_at === "string" ? entry.due_at : null,
});

/**
 * EVERY page of one Box list read, not just the first one: `limit` + `offset`, and `next_marker` when
 * Box answers with a marker instead, until the collection is fully read. Past `max` entries (or when
 * Box's own `total_count` says there are more) the read is REFUSED with `too_many_tasks` — a partial
 * list is a dry run that could call a duplicate "new".
 *
 * A walk that does NOT reach the end of the list is a partial list too, whatever it collected: a page
 * bound that runs out, a `next_marker` Box repeats (the walk would never finish), or a `total_count`
 * that promises more entries than the pages handed over. All three are `too_many_tasks`.
 *
 * @throws {BoxFilesError} `request_failed`/`not_found` for a failed read, `too_many_tasks` past the cap
 *         or for a walk that ended before the list did
 */
async function readPaged(client, path, { fields, max = BOX_TASKS_READ_MAX, pageSize = LIST_LIMIT } = {}) {
  const entries = [];
  let offset = 0;
  let marker = null;
  const seenMarkers = new Set();
  let total = null;
  // The list was walked to its OWN end (its last page, its last marker, its own total). A walk that
  // stops for any other reason — the page bound, a marker repeated for ever — is PARTIAL.
  let complete = false;
  // One page beyond the cap is enough to WALK it; the loop bound is a belt for a Box that never ends.
  const maxPages = Math.ceil(max / pageSize) + 2;
  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ limit: String(pageSize), fields });
    if (marker) {
      query.set("usemarker", "true");
      query.set("marker", marker);
    } else if (offset > 0) {
      query.set("offset", String(offset));
    }
    const data = await readJson(client, `${path}?${query.toString()}`);
    const pageEntries = Array.isArray(data?.entries) ? data.entries : [];
    entries.push(...pageEntries);
    const pageTotal = Number(data?.total_count);
    if (Number.isFinite(pageTotal)) total = pageTotal;
    if (entries.length > max || (Number.isFinite(pageTotal) && pageTotal > max)) {
      throw new BoxFilesError("too_many_tasks");
    }
    const nextMarker = typeof data?.next_marker === "string" && data.next_marker !== "" ? data.next_marker : null;
    if (nextMarker) {
      // A marker Box hands back AGAIN is a walk that would never end: stop, and refuse below.
      if (seenMarkers.has(nextMarker)) break;
      seenMarkers.add(nextMarker);
      marker = nextMarker;
      continue;
    }
    if (pageEntries.length === 0) {
      complete = true;
      break;
    }
    offset += pageEntries.length;
    if (Number.isFinite(pageTotal)) {
      if (offset >= pageTotal) {
        complete = true;
        break;
      }
      continue;
    }
    // No `total_count` at all: a short page is the end of the list.
    if (pageEntries.length < pageSize) {
      complete = true;
      break;
    }
  }
  // AFTER THE LOOP: a read that is not the WHOLE list is refused, never answered from the part it
  // happened to walk — and a `total_count` that promises more than was read says the same thing.
  if (!complete) throw new BoxFilesError("too_many_tasks");
  if (Number.isFinite(total) && entries.length < total) throw new BoxFilesError("too_many_tasks");
  return entries;
}

/** A file's tasks (`GET /files/{id}/tasks`), EVERY page of them, oldest page included. Read-only. */
export async function readFileTasks({ client, fileId } = {}) {
  const entries = await readPaged(client, `/files/${fileId}/tasks`, {
    fields: "id,action,message,completion_rule,due_at,created_at",
  });
  return entries.map(taskOf).filter((task) => task.id !== null);
}

/** One task's assignee LOGINS (`GET /tasks/{id}/assignments`), every page, lower-cased, deduplicated. */
export async function readTaskAssigneeLogins({ client, taskId } = {}) {
  const entries = await readPaged(client, `/tasks/${taskId}/assignments`, {
    fields: "assigned_to,resolution_state,completed_at",
  });
  const logins = [];
  for (const entry of entries) {
    const login = userOf(entry?.assigned_to)?.login;
    if (login && !logins.includes(login)) logins.push(login);
  }
  return logins;
}

/** One task's assignments, every page, as the read tool and the approve read-back both want them. */
export async function readTaskAssignments({ client, taskId } = {}) {
  const entries = await readPaged(client, `/tasks/${taskId}/assignments`, {
    fields: "assigned_to,resolution_state,completed_at",
  });
  return assignmentEntriesOf({ entries });
}

/**
 * One task, in the four fields a read-back compares (`GET /tasks/{id}`): the words, the action, the
 * completion rule and the due date. Read-only, and never Box's error text.
 */
export async function readTaskDetail({ client, taskId } = {}) {
  const data = await readJson(client, `/tasks/${taskId}?fields=${encodeURIComponent("message,action,completion_rule,due_at")}`);
  return {
    message: typeof data?.message === "string" ? data.message : null,
    action: typeof data?.action === "string" ? data.action : null,
    completion_rule: typeof data?.completion_rule === "string" ? data.completion_rule : null,
    due_at: typeof data?.due_at === "string" && data.due_at !== "" ? data.due_at : null,
  };
}

/**
 * Does what Box answered about a task match the SEALED request? The due date is compared by its DATE
 * part only (Box answers an instant, the request carries a calendar day); everything else exactly.
 */
export function taskMatchesSealed(task, target = {}) {
  const detail = task && typeof task === "object" ? task : {};
  if (typeof detail.message !== "string" || detail.message.trim() !== String(target.message || "").trim()) return false;
  if (detail.action !== target.action) return false;
  if (detail.completion_rule !== target.completion_rule) return false;
  const sealedDue = typeof target.due_at === "string" && target.due_at !== "" ? target.due_at : null;
  const boxDue = typeof detail.due_at === "string" && detail.due_at !== "" ? detail.due_at.slice(0, 10) : null;
  return sealedDue === boxDue;
}

/** One task's assignments, as the read tool and the approve read-back both want them. */
export function assignmentEntriesOf(data) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  return entries.map((entry) => {
    const user = userOf(entry?.assigned_to);
    return {
      id: entry?.id === undefined || entry?.id === null ? null : String(entry.id),
      login: user ? user.login : null,
      name: user ? user.name : null,
      resolution_state: typeof entry?.resolution_state === "string" ? entry.resolution_state : null,
      completed_at: typeof entry?.completed_at === "string" ? entry.completed_at : null,
    };
  });
}

const sameLoginSet = (a, b) => {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, i) => value === right[i]);
};

/**
 * THE DRY RUN. Answers `{ok: true}` when nothing on the file matches this message, or
 * `{ok: false, code: "duplicate_task"}` (same message, same SET of logins — nothing may be staged) or
 * `{ok: false, code: "half_assigned", added, missing}` (same message, different set).
 *
 * Every task carrying the message is looked at: ONE duplicate is enough to refuse, and when none is a
 * duplicate the first different-set task supplies the names that differ.
 *
 * @param {{client: object, fileId: string, message: string, logins: string[]}} args
 * @returns {Promise<{ok: boolean, code: string|null, added: string[], missing: string[]}>}
 */
export async function taskDryRun({ client, fileId, message, logins = [] } = {}) {
  const wanted = asString(message).trim();
  const mine = [...new Set(logins.map(loginOf).filter(Boolean))];
  const tasks = await readFileTasks({ client, fileId });
  let half = null;
  for (const task of tasks) {
    if (task.message.trim() !== wanted) continue;
    const theirs = await readTaskAssigneeLogins({ client, taskId: task.id });
    if (sameLoginSet(mine, theirs)) return { ok: false, code: "duplicate_task", added: [], missing: [] };
    if (!half) {
      half = {
        added: mine.filter((login) => !theirs.includes(login)),
        missing: theirs.filter((login) => !mine.includes(login)),
      };
    }
  }
  if (half) return { ok: false, code: "half_assigned", added: half.added, missing: half.missing };
  return { ok: true, code: null, added: [], missing: [] };
}

/* --------------------------------------------------------------------- comments */

/**
 * The file, by id: `{id, rawName, parentId}`. `rawName` is Box's own value (a card escapes it for
 * display, and a read-back compares on the raw one).
 */
export async function readFileHead({ client, fileId } = {}) {
  const data = await readJson(client, `/files/${fileId}?fields=${encodeURIComponent("name,parent")}`);
  const rawName = typeof data?.name === "string" ? data.name : "";
  return {
    id: String(fileId),
    rawName,
    parentId: data?.parent?.id === undefined || data?.parent?.id === null ? null : String(data.parent.id),
  };
}

/**
 * The people who can see the file's OWN parent folder: the folder's owner plus every collaboration's
 * `accessible_by`, each as `{id, login, name}`. This is where a mention's Box user id comes from — a
 * file's parent folder, never another comment.
 */
export async function folderPeople({ client, folderId } = {}) {
  const folder = await readJson(client, `/folders/${folderId}?fields=${encodeURIComponent("name,owned_by")}`);
  const owner = userOf(folder?.owned_by);
  const response = await readJson(
    client,
    `/folders/${folderId}/collaborations?limit=${LIST_LIMIT}&fields=${encodeURIComponent("accessible_by")}`,
  );
  const entries = Array.isArray(response?.entries) ? response.entries : [];
  const collaborators = [];
  const seen = new Set();
  for (const entry of entries) {
    const user = userOf(entry?.accessible_by);
    if (!user || !user.login || seen.has(user.login)) continue;
    seen.add(user.login);
    collaborators.push(user);
  }
  if (owner && owner.login && !seen.has(owner.login)) {
    seen.add(owner.login);
    collaborators.push(owner);
  }
  return { owner, collaborators };
}

/** The Box user a login names inside a folder's people, or null. */
export function mentionUserOf({ people, login } = {}) {
  const wanted = loginOf(login);
  if (!wanted || !people) return null;
  const owner = people.owner;
  if (owner && owner.login === wanted) return owner;
  return people.collaborators.find((user) => user.login === wanted) || null;
}

/**
 * CAN THESE PEOPLE SEE THE FILE? The people of the file's OWN parent folder — its collaborations plus
 * the folder's owner, read the same way a mention is resolved — are the only people Crow assigns a task
 * to or names in a comment: an assignment is an email Box sends, so somebody who cannot open the file
 * must never be assigned it. The staging dry run and the approval call the ONE function, so they can
 * never disagree about who is reachable.
 *
 * `{ok: true}` when every login is there; otherwise `{ok: false, login}` names the first one that is
 * not. A file whose parent folder Crow cannot name is NOBODY reachable (fail closed), never everybody.
 *
 * @returns {Promise<{ok: boolean, login: string|null, people: object|null}>}
 */
export async function fileAccess({ client, fileId, logins = [] } = {}) {
  const wanted = [...new Set(logins.map(loginOf).filter(Boolean))];
  if (wanted.length === 0) return { ok: true, login: null, people: null };
  const head = await readFileHead({ client, fileId });
  if (!head.parentId) return { ok: false, login: wanted[0], people: null };
  const people = await folderPeople({ client, folderId: head.parentId });
  const missing = wanted.find((login) => mentionUserOf({ people, login }) === null);
  return { ok: missing === undefined, login: missing === undefined ? null : missing, people };
}

/**
 * Every `@{…}` token in a message, left to right. `malformed` is true when the message opens one more
 * often than it closes one (`@{`, `@{}`, `@{a{b}}`) — such a message is refused while it is still only
 * a staged request, never sent to Box half-written.
 */
export function mentionTokens(message) {
  const text = asString(message);
  const tokens = [];
  const pattern = /@\{([^{}\n\r]{1,254})\}/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    tokens.push({ inner: match[1], start: match.index, end: match.index + match[0].length });
  }
  const opens = (text.match(/@\{/g) || []).length;
  return { tokens, malformed: opens !== tokens.length };
}

/**
 * Replace every `@{name}` with Box's mention markup `@[<id>:<name>]`, in ONE left-to-right pass, using
 * `resolve(inner) => {id, name}|null`. Answers `{ok: true, tagged}` or `{ok: false, missing}` (the
 * token that could not be resolved) — nothing is sent when any of them cannot be.
 */
export function buildTaggedMessage({ message, tokens = [], resolve } = {}) {
  const text = asString(message);
  let out = "";
  let cursor = 0;
  for (const token of tokens) {
    const hit = typeof resolve === "function" ? resolve(token.inner) : null;
    if (!hit || !hit.id) return { ok: false, tagged: null, missing: token.inner };
    out += text.slice(cursor, token.start) + `@[${hit.id}:${hit.name || token.inner}]`;
    cursor = token.end;
  }
  out += text.slice(cursor);
  return { ok: true, tagged: out, missing: null };
}

/** A file's comments (`GET /files/{id}/comments`), projected to what Crow reads. */
export async function readFileComments({ client, fileId } = {}) {
  const data = await readJson(
    client,
    `/files/${fileId}/comments?limit=${LIST_LIMIT}&fields=${encodeURIComponent("message,tagged_message,created_by,created_at")}`,
  );
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  return entries.map((entry) => ({
    id: entry?.id === undefined || entry?.id === null ? null : String(entry.id),
    message: typeof entry?.message === "string" ? entry.message : null,
    tagged_message: typeof entry?.tagged_message === "string" ? entry.tagged_message : null,
    created_by: userOf(entry?.created_by),
    created_at: typeof entry?.created_at === "string" ? entry.created_at : null,
  }));
}

/**
 * Was this same message posted on this file within the last seven days? A WARNING for the card, never a
 * refusal: the owner may well want to say the same thing again.
 */
export async function recentSameComment({ client, fileId, message, now } = {}) {
  const wanted = asString(message).trim();
  if (!wanted) return false;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let comments;
  try {
    comments = await readFileComments({ client, fileId });
  } catch {
    return false;
  }
  return comments.some((comment) => {
    if (typeof comment.message !== "string" || comment.message.trim() !== wanted) return false;
    const createdAt = comment.created_at === null ? NaN : Date.parse(comment.created_at);
    if (!Number.isFinite(createdAt)) return false;
    return at - createdAt <= BOX_COMMENT_REPEAT_MS;
  });
}