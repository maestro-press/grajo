/**
 * Box for bots (phase 3): a bot's FOLDER SCOPE, judged from Box's own answers.
 *
 * The owner picks a few folders (`box_files.folders` in the MAC'd definition); a granted bot may
 * reach those folders and everything inside them, and nothing else. The rule is strict and by ID
 * (lane B's Rev 1), never by name and never by trusting the request:
 *
 *   IN SCOPE when  an allowed folder id is in the item's OWN `path_collection.entries[].id`,
 *                  OR the item IS an allowed folder (its own id, folder items only),
 *                  OR the item's `parent.id` is an allowed folder id.
 *   REFUSED   when  the `path_collection` is TRUNCATED (`total_count` ≠ the entries it carries — a
 *                   partial ancestry can never prove access), the item is trashed, a shared-link
 *                   argument is present (the `BoxApi` header is never sent for a bot), or the read
 *                   carries no ancestry at all (fail closed).
 *
 * A LISTING or a SEARCH is a scope decision for EVERY entry it returns (Rev 1.1): each child is
 * judged on its own by that same rule before it is returned. Nothing passes because the folder that
 * was asked for was allowed. A search is also RESTRICTED to the granted folders
 * (`ancestor_folder_ids`), so Box itself does not answer from the rest of the account.
 *
 * A task id or a version id first resolves to its FILE, and that file is judged (the resolution is in
 * `./tasks.js`/`./mcp.js`; this module judges the item it is handed).
 *
 * Every sentence here is fixed English (tool texts are English) and says nothing about Box's own
 * answer: Box's error text never reaches a tool result.
 */

/** The fields every bot read asks for: what the scope rule needs, plus what a listing shows. */
export const BOT_ITEM_FIELDS = "id,type,name,size,modified_at,item_status,path_collection,parent";

/** The fixed AI texts of a scope refusal, one per code. */
export const BOX_SCOPE_TEXT = Object.freeze({
  no_folders: "The owner has not picked any Box folders for this bot.",
  out_of_scope: "That is outside the Box folders the owner picked for this bot.",
  trashed: "That item is in the Box trash.",
  shared_link: "Crow does not open Box shared links for a bot.",
  unverified: "Crow could not check this bot's Box folders, so it read nothing.",
});

/** A Box id as a tool argument or an API path may carry it: decimals, never "0", never a sign. */
export function boxIdOf(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : "";
  if (typeof value !== "string") return "";
  return /^[1-9][0-9]{0,19}$/.test(value) ? value : "";
}

/**
 * One id out of a `path_collection` entry, or "". These are Box's own ancestry ids, and the account
 * ROOT ("0") legitimately appears in one — it is only a PICKABLE folder id that may never be "0"
 * (`boxIdOf`). A malformed entry proves nothing, and fails the whole read closed.
 */
const ANCESTOR_ID_RE = /^[0-9]{1,20}$/;
const entryId = (entry) => {
  if (!entry || typeof entry !== "object") return "";
  const value = entry.id;
  const text = typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? String(value)
    : (typeof value === "string" ? value : "");
  return ANCESTOR_ID_RE.test(text) ? text : "";
};

/**
 * The ancestry ids an item's own answer carries, or `null` when that answer cannot prove anything:
 * no `path_collection` at all is NOT "no ancestors", and a truncated one (Box says it has more
 * entries than it sent) can never be read as "the allowed folder is not in there".
 *
 * @returns {string[]|null}
 */
function ancestryOf(item) {
  const collection = item && typeof item === "object" ? item.path_collection : null;
  const entries = collection && Array.isArray(collection.entries) ? collection.entries : null;
  if (!entries) return null;
  const total = collection.total_count;
  if (total !== undefined && total !== null && Number(total) !== entries.length) return null;
  const ids = [];
  for (const entry of entries) {
    const id = entryId(entry);
    if (!id) return null; // an entry that is not an id is a malformed answer
    ids.push(id);
  }
  return ids;
}

/** Is this item trashed, by either spelling Box uses? */
function isTrashed(item) {
  if (!item || typeof item !== "object") return false;
  return item.item_status === "trashed" || item.trashed === true;
}

/**
 * Judge ONE item against the granted folders.
 *
 * @param {{folders: string[], item: object, sharedLink?: string|null}} args
 * @returns {{ok: true} | {ok: false, code: string}}
 */
export function judgeItemInScope({ folders, item, sharedLink = null } = {}) {
  const allowed = Array.isArray(folders) ? folders.map(boxIdOf).filter(Boolean) : [];
  if (allowed.length === 0) return { ok: false, code: "no_folders" };
  if (sharedLink !== null && sharedLink !== undefined && String(sharedLink) !== "") return { ok: false, code: "shared_link" };
  if (!item || typeof item !== "object") return { ok: false, code: "out_of_scope" };
  if (isTrashed(item)) return { ok: false, code: "trashed" };
  const id = boxIdOf(item.id);
  const type = item.type === "folder" ? "folder" : (item.type === "file" ? "file" : "");
  if (!id || !type) return { ok: false, code: "out_of_scope" };
  // The picked folder itself.
  if (type === "folder" && allowed.includes(id)) return { ok: true };
  // Its own parent, when Box answered one.
  const parentId = boxIdOf(item.parent?.id);
  if (parentId && allowed.includes(parentId)) return { ok: true };
  // ...or anything in its own ancestry. No ancestry, or a truncated one, proves nothing.
  const ancestry = ancestryOf(item);
  if (!ancestry) return { ok: false, code: "out_of_scope" };
  return ancestry.some((ancestor) => allowed.includes(ancestor)) ? { ok: true } : { ok: false, code: "out_of_scope" };
}

/** Judge a FOLDER a call names (the parent to list/upload into, or a copy's destination). */
export function judgeFolderInScope({ folders, folder, sharedLink = null } = {}) {
  if (folder && typeof folder === "object" && folder.type !== "folder") return { ok: false, code: "out_of_scope" };
  return judgeItemInScope({ folders, item: { ...folder, type: "folder" }, sharedLink });
}

/**
 * The entries of a folder listing that a bot may see. The folder itself was judged before the call;
 * each CHILD is judged on its own here (Rev 1.1): a child of an allowed folder is inside it, and a
 * child that claims some other ancestry is not. Trashed children and entries that are not Box ids are
 * dropped, never returned.
 *
 * @param {{folders: string[], parentId: string, entries: object[]}} args
 * @returns {object[]}
 */
export function judgeListingEntries({ folders, parentId, entries } = {}) {
  const parent = boxIdOf(parentId);
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    // The parent we just proved is the child's parent; a child that says otherwise is judged on ITS
    // answer (and refused when that answer is not in scope).
    const claimed = entry && typeof entry === "object" ? entry.path_collection : null;
    const item = claimed ? entry : { ...entry, parent: { id: parent } };
    if (judgeItemInScope({ folders, item }).ok) out.push(entry);
  }
  return out;
}

/**
 * The search hits a bot may see: each hit is judged on its OWN ancestry, because a search answers
 * from wherever it likes. A hit that cannot prove its ancestry is not returned.
 */
export function judgeSearchHits({ folders, entries } = {}) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => judgeItemInScope({ folders, item: entry }).ok);
}

/** The `ancestor_folder_ids` value a bot's search is restricted to (never empty: no folders is a refusal). */
export function searchScopeParam(folders) {
  return (Array.isArray(folders) ? folders.map(boxIdOf).filter(Boolean) : []).join(",");
}

/**
 * A Box request's init with any shared-link argument removed. A bot never opens a shared link, so the
 * `BoxApi: shared_link=…` header is dropped from every bot call whatever a caller (or a future tool)
 * sends, and a `shared_link` query parameter is reported as the refusal it would be.
 *
 * @returns {{init: object, sharedLink: string|null}}
 */
export function withoutSharedLink(init = {}) {
  const headers = init && typeof init.headers === "object" && init.headers !== null ? { ...init.headers } : null;
  let sharedLink = null;
  if (headers) {
    for (const name of Object.keys(headers)) {
      if (/^(boxapi|shared[-_]?link)$/i.test(name)) {
        if (sharedLink === null) sharedLink = String(headers[name]);
        delete headers[name];
      }
    }
  }
  const url = typeof init?.url === "string" ? init.url : "";
  if (sharedLink === null && /[?&](?:shared_link|boxapi)=/i.test(url)) sharedLink = "in-url";
  return { init: headers ? { ...init, headers } : { ...init }, sharedLink };
}