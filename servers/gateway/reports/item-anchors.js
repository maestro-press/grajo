/**
 * Item anchors: the per-item targets a report run page offers and a tier-c email links to.
 *
 * THE ITEM ID CONVENTION: a row that reaches a `cards` or `table` present block may carry a stable
 * `id` (a string, or a safe integer). With no `id` the item has no anchor, and nothing is guessed from
 * its other fields. The id is DATA from a source (a collector's batch file, a mail, a model), never HTML.
 *
 * THE TOKEN RULE (`itemAnchorToken`): `item-` followed by the id with every byte outside
 * `[A-Za-z0-9._:-]` written as `_XX` (the byte's two upper-case hex digits, UTF-8). `_` is not in the
 * allowed set, so it is always an escape and the mapping is injective: two ids never share a token.
 * A token whose id part would pass 120 characters keeps its first 100 and ends `-<sha256 prefix>`
 * (12 hex) of the WHOLE id, so a long id stays stable and stays distinct. A `%` is never produced: a
 * fragment is percent-decoded by the browser before it is matched against an element id.
 *
 * WHERE THE ANCHORS TRAVEL: the present blocks list `{anchor, label}` per shown row on their section; the
 * assembly (document.js) keeps the first of each token in `source.itemAnchors`, stored with the
 * version. The run page renders them as `id` targets and the email layout links them. Both read through
 * `readItemAnchors`, which re-checks every entry, because a stored row is input.
 */
import { createHash } from "node:crypto";

export const ANCHOR_PREFIX = "item-";
/** The longest id part of a token. */
export const ANCHOR_ID_MAX = 120;
/** How many characters of a long id are kept before the digest. */
const KEPT_BEFORE_DIGEST = 100;
/** The longest label an anchor carries. */
export const ANCHOR_LABEL_MAX = 200;
/** The most anchors one document carries. */
export const MAX_ANCHORS = 500;

const TOKEN = new RegExp(`^${ANCHOR_PREFIX}(?:[A-Za-z0-9.:\\-]|_[0-9A-F]{2})+$`);
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function escapeId(id) {
  let out = "";
  for (const byte of Buffer.from(id, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += byte < 0x80 && /[A-Za-z0-9.:\-]/.test(ch)
      ? ch
      : `_${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/**
 * The anchor token for one item id, or null when the value is not an id (not a non-empty string or a
 * safe integer).
 * @param {*} id
 * @returns {string|null}
 */
export function itemAnchorToken(id) {
  let raw;
  if (typeof id === "string") raw = id;
  else if (Number.isSafeInteger(id)) raw = String(id);
  else return null;
  if (!raw.trim()) return null;
  let part = escapeId(raw);
  if (part.length > ANCHOR_ID_MAX) {
    // Never cut an escape in half.
    let cut = KEPT_BEFORE_DIGEST;
    const tail = part.lastIndexOf("_", cut - 1);
    if (tail >= 0 && tail > cut - 3) cut = tail;
    part = `${part.slice(0, cut)}-${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
  }
  return `${ANCHOR_PREFIX}${part}`;
}

function labelText(value) {
  const flat = String(value == null ? "" : value).replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  return flat.length > ANCHOR_LABEL_MAX ? `${flat.slice(0, ANCHOR_LABEL_MAX - 1)}…` : flat;
}

/**
 * The anchors of the rows a block shows: one `{anchor, label}` per row that carries an `id`, the label
 * being the row's first shown field. `read` is the block's own field reader.
 */
export function anchorsOfRows(rows, labelField, read) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row == null || typeof row !== "object") continue;
    const anchor = itemAnchorToken(Object.hasOwn(row, "id") ? row.id : undefined);
    if (!anchor) continue;
    const raw = labelField ? read(row, labelField) : undefined;
    const label = labelText(raw != null && typeof raw === "object" ? "" : raw) || labelText(row.id);
    out.push({ anchor, label });
  }
  return out;
}

/**
 * The anchors a stored or claimed list holds, re-checked: well-formed tokens only, labels collapsed to one
 * line and bounded, the first of a token kept, at most `MAX_ANCHORS`.
 * @param {*} list
 * @returns {{anchor: string, label: string}[]}
 */
export function readItemAnchors(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (entry == null || typeof entry !== "object" || typeof entry.anchor !== "string") continue;
    const anchor = entry.anchor;
    if (anchor.length > ANCHOR_PREFIX.length + ANCHOR_ID_MAX + 12 || !TOKEN.test(anchor) || seen.has(anchor)) continue;
    seen.add(anchor);
    out.push({ anchor, label: labelText(entry.label) });
    if (out.length >= MAX_ANCHORS) break;
  }
  return out;
}

