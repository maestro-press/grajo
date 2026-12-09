/**
 * The diff between a report's HEAD revision and the revision its live seal names, and the digest a
 * decision on it is bound to.
 *
 * ONE IMPLEMENTATION, THREE CALLERS: the report card (`card-view.js`, which a Perch chat and the
 * Reports page's pending section are drawn from), the one-tap Apply route (`POST /:id/apply`), and the
 * owner's recipe save (`approvals.js`, which refuses a live save while a change it has not seen is
 * waiting). They must agree on what "the diff" is and what its digest covers, or a tap could approve
 * one thing and a save bless another, so the diff lives here and every caller reads it from here.
 *
 * WHAT A DIFF IS:
 *   - a block that was added, changed or removed, matched by block id (`blockId`, `type`, `kind`,
 *     `change`) with both sides' whole settings;
 *   - a RECIPE-LEVEL key that differs (`blockId: null`, `type: "recipe"`), one entry per top-level key
 *     other than `blocks` (`emptyText` and anything a later save adds), each side's value written as a
 *     one-key object so a card prints it with the same `key: value` lines it prints settings with;
 *   - a reordering of the block ids the two revisions have in common (`blockId: null`, `type: "order"`),
 *     with each side's id order under `{order: [ids]}`.
 * When either revision cannot be read or parsed the diff is `unreadable` and there is nothing to show;
 * a caller must refuse on it rather than treat it as "no change".
 *
 * THE DIGEST (`changesHashOf`) is a sha256 over the canonical JSON of every entry (both sides' whole
 * settings) plus both revisions AND both revisions' own stored `recipe_hash`. The hashes are folded in
 * on purpose: a save can differ in something no entry spells out, and a difference no entry shows must
 * still move the digest. A cut (bounded) list hashes differently from the diff it came from, which is
 * what keeps a list a page could only show in part from ever matching a decision.
 *
 * Every revision is read from its OWN `recipe_json`; the hash columns beside it are read as part of the
 * digest exactly as stored, and never trusted as the truth about the text.
 *
 * PURE of approvals and of any seal: this module reads two revision rows and the report's revision
 * numbers, and writes nothing. That is what lets `approvals.js` import it without a cycle
 * (`card-view.js` imports approvals, so the diff could not live there and be read by the gate).
 */
import { createHash } from "node:crypto";
import { BLOCKS } from "./blocks/index.js";
import { getRevision } from "./store.js";

/** How many entries a card LISTS. The diff and its digest are computed over every entry. */
export const MAX_CHANGES = 40;

/** How much of one settings object a card carries, as JSON text. */
const SETTINGS_MAX_BYTES = 16 * 1024;

/** What a settings object over the bound is replaced by. */
const TRUNCATED_SETTINGS = Object.freeze({ _truncated: true });

export function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/** A value's JSON text, or null when JSON cannot carry it faithfully. */
export function jsonOf(value) {
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? json : null;
  } catch {
    return null;
  }
}

/**
 * One settings object as a card carries it: the object itself, untouched, or the truncation marker
 * when it is larger than the bound (or cannot be written as JSON at all).
 *
 * @param {*} settings a block's `settings`
 * @returns {{value: *, truncated: boolean}}
 */
export function boundedSettings(settings) {
  if (settings === undefined) return { value: null, truncated: false };
  const json = jsonOf(settings);
  if (json == null || Buffer.byteLength(json, "utf8") > SETTINGS_MAX_BYTES) {
    return { value: { ...TRUNCATED_SETTINGS }, truncated: true };
  }
  return { value: settings, truncated: false };
}

/* ------------------------------------------------------------------------ block kinds */

/**
 * The kind of one block type: the server's own registry first, then the caller's narrower one. A type
 * neither knows answers null, which is never `source` here (see `changeKind` for the null-registry
 * case).
 */
function kindOfType(registry, type) {
  if (typeof type !== "string" || !type) return null;
  if (Object.hasOwn(BLOCKS, type)) return BLOCKS[type].kind;
  if (registry == null || typeof registry !== "object" || !Object.hasOwn(registry, type)) return null;
  const entry = registry[type];
  return entry != null && typeof entry === "object" && typeof entry.kind === "string" ? entry.kind : null;
}

/**
 * Does the registry (the server's first, then the caller's) mark this type source-bearing? A `shape`
 * block that reads something the owner approved (`enrich_lookup` joins another source block's items)
 * is source-bearing whatever its kind is called, and a change to it is never a free one.
 */
function isSourceBearingType(registry, type) {
  if (typeof type !== "string" || !type) return false;
  if (Object.hasOwn(BLOCKS, type)) return BLOCKS[type].sourceBearing === true;
  if (registry == null || typeof registry !== "object" || !Object.hasOwn(registry, type)) return false;
  const entry = registry[type];
  return entry != null && typeof entry === "object" && entry.sourceBearing === true;
}

/**
 * A changed block's kind, as a card names it: `source` for a source-shaped or source-bearing type,
 * `custom` for the report's own step (which is source-bearing too, and keeps its own kind because its
 * approval is a step revision), `free` for anything else. A caller with no block registry at all
 * (`registry: null`) is the same fail-closed case the approvals module gives it: every block counts as
 * source-bearing, so an unknown type is never shown as free.
 */
function changeKind(registry, type) {
  if (registry === null) return "source";
  const kind = kindOfType(registry, type);
  if (kind === "source") return "source";
  if (kind === "custom") return "custom";
  // A shape block that reads something the owner approved (`enrich_lookup`) is source-bearing whatever
  // its kind is called, so a change to it is never shown as a free one.
  if (isSourceBearingType(registry, type)) return "source";
  return "free";
}

/* --------------------------------------------------------------------- recipe blocks */

/**
 * One saved revision as this module reads it: its parsed recipe, that recipe's blocks and the revision
 * row's own stored `recipe_hash`. Null when the revision is missing, or when its text is not a recipe.
 * A report nobody saved yet (revision 0) answers null here, like a revision that cannot be read.
 */
export async function revisionOf(db, reportId, rev) {
  const number = Number(rev);
  if (!Number.isInteger(number) || number < 1) return null;
  let revision;
  try {
    revision = await getRevision(db, reportId, number);
  } catch {
    return null;
  }
  if (!revision) return null;
  let recipe;
  try {
    recipe = JSON.parse(text(revision.recipe_json));
  } catch {
    return null;
  }
  if (recipe == null || typeof recipe !== "object" || Array.isArray(recipe) || !Array.isArray(recipe.blocks)) {
    return null;
  }
  return { recipe, blocks: recipe.blocks, hash: text(revision.recipe_hash) };
}

/** The blocks of a list by id, the first of each id winning (a duplicate id is not one block twice). */
export function blocksById(blocks) {
  const map = new Map();
  for (const block of blocks) {
    if (block == null || typeof block !== "object" || Array.isArray(block)) continue;
    const id = typeof block.id === "string" ? block.id : "";
    if (!id || map.has(id)) continue;
    map.set(id, block);
  }
  return map;
}

/** Do two blocks say the same thing? The type and the settings, not the id they are matched by. */
function sameBlock(left, right) {
  if (text(left?.type) !== text(right?.type)) return false;
  const a = jsonOf(left?.settings === undefined ? null : left.settings);
  const b = jsonOf(right?.settings === undefined ? null : right.settings);
  return a != null && a === b;
}

/**
 * One entry of the diff: which block, of what type and kind, added, changed or removed, with each
 * side's WHOLE settings object (null on the side the block is missing from).
 */
function diffEntry(registry, blockId, headBlock, liveBlock, change) {
  const type = text((headBlock ?? liveBlock)?.type);
  return {
    blockId,
    type,
    kind: changeKind(registry, type),
    change,
    before: liveBlock == null || liveBlock.settings === undefined ? null : liveBlock.settings,
    after: headBlock == null || headBlock.settings === undefined ? null : headBlock.settings,
  };
}

/**
 * Every added, changed or removed block between the head revision and the live one, matched by block
 * id, in head order and then the live revision's removed blocks in its own order. Unbounded: what a
 * card lists is a later cut of this list, and the hash is over all of it.
 */
function diffEntries(registry, headBlocks, liveBlocks) {
  const head = blocksById(headBlocks);
  const sealed = blocksById(liveBlocks);
  const out = [];
  for (const [id, block] of head) {
    if (!sealed.has(id)) {
      out.push(diffEntry(registry, id, block, null, "added"));
      continue;
    }
    const before = sealed.get(id);
    if (!sameBlock(block, before)) out.push(diffEntry(registry, id, block, before, "changed"));
  }
  for (const [id, block] of sealed) {
    if (!head.has(id)) out.push(diffEntry(registry, id, null, block, "removed"));
  }
  return out;
}

/**
 * The recipe-level keys that differ between the live revision and the head, one entry each: every
 * top-level key other than `blocks`. Each side is that key's WHOLE value as a one-key object, the same
 * `{[key]: value}` shape a block entry carries as its settings, so a card prints both sides with the
 * `key: value` lines it already has. A key present on one side only reads null on the other.
 *
 * These are free by construction: `blocks` is the one top-level key a run reads as instructions, and a
 * key that is not that one (a run's empty text, a heading) is presentational. `recipe_hash` is folded
 * into the digest as well, so a difference no entry here spells out still moves the hash.
 */
function recipeChanges(headRecipe, liveRecipe) {
  const keys = new Set([...Object.keys(headRecipe), ...Object.keys(liveRecipe)]);
  const out = [];
  for (const key of [...keys].sort()) {
    if (key === "blocks") continue;
    const after = headRecipe[key];
    const before = liveRecipe[key];
    if (jsonOf(after) === jsonOf(before)) continue;
    out.push({
      blockId: null,
      type: "recipe",
      kind: "free",
      change: "changed",
      before: { [key]: before === undefined ? null : before },
      after: { [key]: after === undefined ? null : after },
    });
  }
  return out;
}

/** The block ids of one revision in its own order, the first of each id winning (as `blocksById`). */
function orderOf(blocks) {
  return [...blocksById(blocks).keys()];
}

/**
 * The reordering entry, when the two revisions order the block ids they have IN COMMON differently.
 * Only the common ids count: a block added or removed already has its own entry, and its position
 * relative to the others is what that entry is about. Both sides are `{order: [ids]}` so a card
 * prints them with the same lines it prints settings with.
 */
function orderChange(headBlocks, liveBlocks) {
  const after = orderOf(headBlocks);
  const before = orderOf(liveBlocks);
  const liveIds = new Set(before);
  const common = new Set(after.filter((id) => liveIds.has(id)));
  const headOrder = after.filter((id) => common.has(id));
  const liveOrder = before.filter((id) => common.has(id));
  if (canonicalText(headOrder) === canonicalText(liveOrder)) return null;
  return {
    blockId: null,
    type: "order",
    kind: "free",
    change: "changed",
    before: { order: liveOrder },
    after: { order: headOrder },
  };
}

/** A value with every object's keys sorted, so two equal settings objects write the same text. */
function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonicalValue(value[key]);
    return sorted;
  }
  return value;
}

/** One value as canonical JSON text. */
function canonicalText(value) {
  return JSON.stringify(canonicalValue(value));
}

/** Does this settings object fit a card's bound? */
export function oversizedSettings(settings) {
  if (settings === undefined) return false;
  const json = jsonOf(settings);
  return json == null || Buffer.byteLength(json, "utf8") > SETTINGS_MAX_BYTES;
}

/**
 * The digest of one whole diff: sha256 over the canonical JSON of every entry (both sides' whole
 * settings, their block id, type, kind and change word) together with the head and live revisions and
 * BOTH revisions' own stored `recipe_hash`. The same diff in any key order hashes alike; a cut or
 * bounded list hashes differently from the diff it came from, which is what keeps a truncated diff from
 * ever matching a decision; and a save that differs in something no entry spells out still moves the
 * digest, because the two revisions' `recipe_hash` values are part of what is hashed.
 *
 * @param {number} headRev the head revision the diff was computed from
 * @param {number|null} liveRev the live revision it was compared with
 * @param {Array<{blockId: string|null, type: string, kind: string, change: string, before: *,
 *   after: *}>} entries the diff's entries
 * @param {{head?: string, live?: string}|null} [hashes] the two revisions' stored `recipe_hash`
 * @returns {string} 64 lowercase hex characters
 */
export function changesHashOf(headRev, liveRev, entries, hashes = null) {
  const changes = (Array.isArray(entries) ? entries : []).map((entry) => ({
    blockId: entry?.blockId == null ? null : entry.blockId,
    type: entry?.type,
    kind: entry?.kind,
    change: entry?.change,
    before: entry?.before === undefined ? null : entry.before,
    after: entry?.after === undefined ? null : entry.after,
  }));
  const recipeHashes = { head: text(hashes?.head), live: text(hashes?.live) };
  return createHash("sha256")
    .update(canonicalText({ headRev, liveRev, recipeHashes, changes }), "utf8")
    .digest("hex");
}

/** One diff entry as it travels to a page: each side bounded, and `truncated` when either was cut. */
function cardChangeEntry(entry) {
  const before = boundedSettings(entry.before);
  const after = boundedSettings(entry.after);
  const out = {
    blockId: entry.blockId,
    type: entry.type,
    kind: entry.kind,
    change: entry.change,
    before: before.value,
    after: after.value,
  };
  if (before.truncated || after.truncated) out.truncated = true;
  return out;
}

/**
 * The WHOLE diff between one report's head revision and the revision its live seal names, with the
 * digest a decision on it is bound to. It answers for the revisions alone: whether a card should show
 * the diff, and whether a report is live at all, are its CALLERS' questions (the report card's
 * `computeReportChanges` adds them; the owner save's gate asks unconditionally, because a bot that wrote
 * a revision straight into the database does not set the flag a card looks at).
 *
 * `truncated` means the diff has more entries than a page lists, or one entry's settings is larger than
 * the bound: the page shows what fits and no decision may be taken on the digest, because `changesHash`
 * is the digest of the whole diff and never of the list a page shows. `unreadable` means either revision
 * could not be read or parsed: there is no diff, and nothing may be decided on it.
 *
 * @param {object} db
 * @param {{id: string, recipe_rev: *, live_rev: *}} report a `reports` row
 * @param {Record<string, object>|null|undefined} [registry] the block registry (a null one counts every
 *   block as source-bearing)
 * @returns {Promise<{changes: Array<object>, truncated: boolean, unreadable: boolean, headRev: number,
 *   changesHash: string}>}
 */
export async function recipeDiffOf(db, report, registry = undefined) {
  const headNumber = Number(report?.recipe_rev);
  const liveNumber = report?.live_rev == null ? null : Number(report.live_rev);
  const headRev = Number.isFinite(headNumber) ? headNumber : 0;
  const liveRev = Number.isFinite(liveNumber) ? liveNumber : null;
  const empty = (unreadable) => ({
    changes: [],
    truncated: false,
    unreadable,
    headRev,
    changesHash: changesHashOf(headRev, liveRev, []),
  });
  const head = await revisionOf(db, report.id, headRev);
  const liveRevision = await revisionOf(db, report.id, liveRev);
  if (!head || !liveRevision) return empty(true);
  const entries = diffEntries(registry, head.blocks, liveRevision.blocks);
  entries.push(...recipeChanges(head.recipe, liveRevision.recipe));
  const reorder = orderChange(head.blocks, liveRevision.blocks);
  if (reorder) entries.push(reorder);
  const truncated = entries.length > MAX_CHANGES
    || entries.some((entry) => oversizedSettings(entry.before) || oversizedSettings(entry.after));
  return {
    changes: entries.slice(0, MAX_CHANGES).map(cardChangeEntry),
    truncated,
    unreadable: false,
    headRev,
    changesHash: changesHashOf(headRev, liveRev, entries, {
      head: head.hash,
      live: liveRevision.hash,
    }),
  };
}

export default recipeDiffOf;