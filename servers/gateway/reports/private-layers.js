/**
 * Private boundary layers: the one place that decides whether a delivery can ever reach a public reader, and
 * whether a recipe names a boundary set whose terms allow it in the owner's own household reports only.
 *
 * WHY. A boundary set can carry `audience: "private"` in its receipt (`servers/shared/boundary-sets.js`):
 * the owner's data (a county appraisal district's subdivision layer) came from a source whose terms allow it
 * in a private household report and nowhere else. Three enforcement points need the same two answers, and
 * they must not drift apart:
 *
 *   - the `layered_map` block (`blocks/present/layered-map.js`) draws a private layer ONLY when the run's
 *     delivery can never mint a public link, and marks its result `privateLayers: true` when it did;
 *   - the `choropleth` block (`blocks/present/choropleth.js`) is judged by the SAME rule and through the
 *     same two functions: a private set is drawn only on such a run (the whole map is that one set, so a
 *     refused one draws nothing and leaves `private_layer_refused`), and a drawn one marks the result the
 *     same `privateLayers: true` way;
 *   - go-live (`approvals.js`) asks the OWNER about a recipe that names a private set — in a `layered_map` OR
 *     a `choropleth` — for the destinations its delivery reaches (`reports/private-release.js`:
 *     `private_layer_choice`); a set with no readable receipt, and a private-reports-only project, keep the
 *     flat `private_layer_public_link` refusal because there is nothing the owner could pin;
 *   - an out-of-Crow publish (`scripts/data-dashboard/publish-dashboard-post.mjs`) ASKS the owner for a
 *     `blog` release before such a recipe reaches a blog page: the first run prints the layers and a digest
 *     and writes nothing, and the same run with `--confirm <digest>` seals the yes for that revision
 *     (`reports/private-release.js`).
 *
 * WHAT A PUBLIC LINK IS. `delivery.js` mints a public `/r/<token>` for a recipient whose tier is NOT `c`
 * (`links.js` `commentTierOf`, tier `c` being the owner's own dashboard page) on any delivery mode that
 * mails at all. So the answer is "a public link is possible" when the mode is one this product's mail
 * layout builds (`email_full`, `email_link`, `both`) AND the tier in force is `a` or `b`. `crow_only` and
 * `dashboard` mail nobody, and tier `c` opens the dashboard page and mints no token.
 *
 * FAIL CLOSED. A subject this file cannot read (no report and no live set, a missing mode, a tier that is
 * neither `a`, `b` nor `c`, an empty one) is answered as "a public link is possible", so a private layer is
 * refused rather than drawn. A receipt that exists and cannot be READ (a symlink out of the folder, a file
 * over its cap, a receipt that does not parse) is answered as private for the same reason; a set whose
 * receipt is simply not there is not private, because the block cannot draw it at all (`file_not_found` is
 * its own warning in `layered_map`).
 *
 * THE TOMBSTONES (`<boundaries>/.private-tombstones.json`). Removing a set deletes the file that carries its
 * audience, so the receipt alone would forget that the set was ever private — and a run that drew it long
 * ago would read as ordinary on the next judgement. So the owner's CLI (`scripts/cli/boundary-set.mjs`)
 * records the id of a set it removes while the receipt says private, and a tombstoned id is private HERE and
 * in every judgement `reports/layer-privacy.js` makes. The file is written only by that CLI, read with the
 * same confined-read rules as a receipt (`readConfinedFile`: no symlink out of the folder, a regular file,
 * the size cap), and a file that exists and cannot be read makes EVERY id private. The owner clears one by
 * deliberately adding that id again WITHOUT `--private`, which is the one place the file loses an entry.
 *
 * NO NETWORK, no database: this module reads receipt files inside a boundary folder and nothing else.
 */
import { createHash } from "node:crypto";
import {
  MAX_PROVENANCE_BYTES, boundaryFileNames, isBoundarySetId, parseProvenance, readConfinedFile,
} from "../../shared/boundary-sets.js";

/** The tombstone file's name inside a project's boundaries folder (a dotfile: `list` never sees it). */
export const PRIVATE_TOMBSTONE_FILENAME = ".private-tombstones.json";

/** The most the tombstone file may hold; a bigger one is read as unreadable, so every id is private. */
export const MAX_PRIVATE_TOMBSTONE_BYTES = 256 * 1024;

/** The record version the tombstone document carries. */
export const PRIVATE_TOMBSTONE_VERSION = 1;

/** The delivery modes whose mail this product builds: the only ones that can carry a link of any kind. */
export const LINK_CAPABLE_DELIVERY_MODES = Object.freeze(["email_full", "email_link", "both"]);

/** The tier whose link is the owner's own dashboard page (no public token is minted for it). */
export const DASHBOARD_TIER = "c";

/** The tiers whose link is a public `/r/<token>` page a reader outside Crow can open. */
export const PUBLIC_TIERS = Object.freeze(["a", "b"]);

/** The warning code a private layer the run may not draw leaves in the block's own list. */
export const PRIVATE_LAYER_REFUSED = "private_layer_refused";

/** The refusal code go-live keeps for a private layer nothing can pin (and for a private-only project). */
export const PRIVATE_LAYER_PUBLIC_LINK = "private_layer_public_link";

/**
 * The reason a send row is settled with when that recipient's tier would put a private layer behind a public
 * link (`delivery.js`): the send log's own word, and the owner notice's code.
 */
export const PRIVATE_LAYER = "private_layer";

function text(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

/**
 * The delivery mode of a subject that names one, in either spelling: a VERIFIED live set (`deliveryMode`,
 * `commentTierDefault`) or a `reports` row (`delivery_mode`, `comment_tier_default`).
 */
function modeOf(subject) {
  if (subject == null || typeof subject !== "object") return "";
  const raw = subject.deliveryMode !== undefined ? subject.deliveryMode : subject.delivery_mode;
  return text(raw).trim();
}

/** The default comment tier of the same subject, in either spelling. */
function tierOf(subject) {
  if (subject == null || typeof subject !== "object") return "";
  const raw = subject.commentTierDefault !== undefined
    ? subject.commentTierDefault
    : subject.comment_tier_default;
  return text(raw).trim();
}

/**
 * Can a delivery under this subject's rule ever mint a PUBLIC `/r/<token>` link? A caller that has a
 * verified live set must pass it (that is the mode and tier the owner approved); only otherwise the report
 * row. Anything this file cannot read answers `true` (fail closed).
 *
 * @param {*} subject a live set, a report row, or nothing
 * @returns {boolean}
 */
export function deliveryCanMintPublicLink(subject) {
  const mode = modeOf(subject);
  if (!LINK_CAPABLE_DELIVERY_MODES.includes(mode)) {
    // `crow_only` and `dashboard` mail nobody; every other word is not a mode this product mails with, so it
    // is unknown here and the answer is "a public link is possible".
    return !(mode === "crow_only" || mode === "dashboard");
  }
  const tier = tierOf(subject);
  // Tier `c` opens the owner's dashboard page. An empty or unrecognised tier is not `c`, so it refuses.
  return tier !== DASHBOARD_TIER;
}

/**
 * Every boundary set id ONE block names, in the order the block names them, once each inside that block:
 * a `layered_map`'s `settings.layers[].boundarySet` and a grouped map's `settings.groupBy.frameSet`, or the
 * one set a `choropleth` names in `settings.boundarySet`. Values that are not a well-formed id are left out
 * here (the block's own validation refuses them before it reads anything), and a block of any other type
 * names none.
 *
 * @param {*} block one entry of a recipe's `blocks`
 * @returns {string[]}
 */
function blockSetIds(block) {
  if (block == null || typeof block !== "object") return [];
  const settings = block.settings != null && typeof block.settings === "object" ? block.settings : {};
  const ids = [];
  const add = (value) => {
    if (typeof value !== "string" || !isBoundarySetId(value)) return;
    if (!ids.includes(value)) ids.push(value);
  };
  if (block.type === "layered_map") {
    for (const layer of Array.isArray(settings.layers) ? settings.layers : []) {
      if (layer != null && typeof layer === "object") add(layer.boundarySet);
    }
    const group = settings.groupBy != null && typeof settings.groupBy === "object" ? settings.groupBy : null;
    if (group) add(group.frameSet);
  } else if (block.type === "choropleth") {
    add(settings.boundarySet);
  }
  return ids;
}

/**
 * The boundary set ids a recipe's blocks of one type name, in recipe order, once each. `type` null means
 * every type that draws a set (the whole-recipe scan go-live and the blog publish use).
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @param {"layered_map"|"choropleth"|null} type
 * @returns {string[]}
 */
function recipeSetIds(recipe, type) {
  const blocks = Array.isArray(recipe?.blocks) ? recipe.blocks : [];
  const ids = [];
  for (const block of blocks) {
    if (type != null && (block == null || typeof block !== "object" || block.type !== type)) continue;
    for (const id of blockSetIds(block)) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * The boundary set ids a recipe's `layered_map` blocks name, in recipe order, once each: every
 * `settings.layers[].boundarySet` and a grouped map's `settings.groupBy.frameSet`. Values that are not a
 * well-formed id are left out here (the block's own validation refuses them before it reads anything).
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @returns {string[]}
 */
export function layeredMapSetIds(recipe) {
  return recipeSetIds(recipe, "layered_map");
}

/**
 * The boundary set ids a recipe's `choropleth` blocks name, in recipe order, once each (one set per block):
 * part of the same whole-recipe scan go-live and the blog publish run, so a private set a choropleth draws is
 * refused there exactly as a private `layered_map` layer is.
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @returns {string[]}
 */
export function choroplethSetIds(recipe) {
  return recipeSetIds(recipe, "choropleth");
}

/**
 * EVERY boundary set id a recipe names, in recipe order, once each: each block's own sets as they come — a
 * `layered_map`'s layers and frame set, a `choropleth`'s set. This is the list `privateSetInRecipe` walks, so
 * neither block can be the one that gets missed.
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @returns {string[]}
 */
export function recipeSetIdsInOrder(recipe) {
  return recipeSetIds(recipe, null);
}

/**
 * One set's receipt, as the four states this module judges: `private`, `ordinary`, `missing` (no receipt at
 * all: the set cannot be drawn) and `unreadable` (there and not provable). An id that is not a set id is
 * never a path and never public, so it is `unreadable` rather than `missing`.
 *
 * @param {string} dirPath the project's boundaries folder
 * @param {string} id a boundary set id
 * @returns {"private"|"ordinary"|"missing"|"unreadable"}
 */
function receiptState(dirPath, id) {
  if (!isBoundarySetId(id)) return "unreadable";
  try {
    const receipt = parseProvenance(
      readConfinedFile(dirPath, boundaryFileNames(id).provenance, MAX_PROVENANCE_BYTES),
      id,
    );
    return receipt.audience === "private" ? "private" : "ordinary";
  } catch (err) {
    const code = err != null && typeof err.code === "string" ? err.code : "";
    return code === "file_not_found" ? "missing" : "unreadable";
  }
}

const NO_TOMBSTONES = Object.freeze({ ids: Object.freeze([]), broken: false });

/**
 * The ids this project has tombstoned (a set removed while its receipt said private), and whether the record
 * itself can be read at all.
 *
 * `broken: true` means the file is THERE and cannot be used (over its cap, a symlink out of the folder, not
 * JSON, not the shape below): nothing here can say which ids were private, so every id counts as private. A
 * file that is simply not there is the ordinary case and tombstone nothing.
 *
 * @param {string} dirPath the project's boundaries folder
 * @returns {{ids: string[], broken: boolean}}
 */
export function readPrivateTombstones(dirPath) {
  let bytes;
  try {
    bytes = readConfinedFile(dirPath, PRIVATE_TOMBSTONE_FILENAME, MAX_PRIVATE_TOMBSTONE_BYTES);
  } catch (err) {
    const code = err != null && typeof err.code === "string" ? err.code : "";
    if (code === "file_not_found") return NO_TOMBSTONES;
    return { ids: [], broken: true };
  }
  let doc;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  } catch {
    return { ids: [], broken: true };
  }
  if (doc == null || typeof doc !== "object" || Array.isArray(doc)) return { ids: [], broken: true };
  if (doc.v !== PRIVATE_TOMBSTONE_VERSION || !Array.isArray(doc.ids)) return { ids: [], broken: true };
  const ids = new Set();
  for (const id of doc.ids) {
    if (!isBoundarySetId(id)) return { ids: [], broken: true };
    ids.add(id);
  }
  return { ids: [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), broken: false };
}

/**
 * The exact bytes the CLI writes for a tombstone list: the one shape `readPrivateTombstones` accepts, sorted
 * and deduplicated, so a rewrite of the same set of ids is the same file.
 *
 * @param {string[]} ids
 * @returns {string}
 */
export function privateTombstoneDocument(ids) {
  const kept = new Set();
  for (const id of Array.isArray(ids) ? ids : []) if (isBoundarySetId(id)) kept.add(id);
  const list = [...kept].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `${JSON.stringify({ v: PRIVATE_TOMBSTONE_VERSION, ids: list }, null, 2)}\n`;
}

/**
 * One set's audience, from its receipt alone (`parseProvenance`): `"private"`, or null for an ordinary set.
 * A missing receipt is not private (nothing can be drawn from a set that does not load); a receipt that is
 * there and cannot be read or checked is PRIVATE, because this file cannot prove otherwise. A TOMBSTONED id
 * is private too, whatever is (or is not) on disk, as is every id when the tombstone file itself is broken.
 *
 * @param {string} dirPath the project's boundaries folder
 * @param {string} id a boundary set id
 * @returns {"private"|null}
 */
export function boundarySetAudience(dirPath, id) {
  const tombstones = readPrivateTombstones(dirPath);
  if (tombstones.broken) return "private";
  if (typeof id === "string" && tombstones.ids.includes(id)) return "private";
  const state = receiptState(dirPath, id);
  return state === "private" || state === "unreadable" ? "private" : null;
}

/**
 * One set id named by a SEALED record (`reports/mail-seal.js` `boundarySets`), judged as it stands NOW. This
 * is the strictest of the three reads in this module: a set the receipt now calls private, a receipt that
 * cannot be read, a tombstoned id — and also an id NOTHING can account for (no receipt and no tombstone),
 * because a run that sealed it drew SOMETHING under that name and this folder can no longer say what.
 *
 * @param {string} dirPath the project's boundaries folder (null: nothing can be read, so every id refuses)
 * @param {string} id a boundary set id
 * @returns {"private"|"unknown"|null} `null` only for an ordinary set with a readable receipt
 */
export function sealedSetAudience(dirPath, id) {
  if (!dirPath) return "private";
  const tombstones = readPrivateTombstones(dirPath);
  if (tombstones.broken) return "private";
  if (!isBoundarySetId(id)) return "private";
  if (tombstones.ids.includes(id)) return "private";
  const state = receiptState(dirPath, id);
  if (state === "private" || state === "unreadable") return "private";
  if (state === "missing") return "unknown";
  return null;
}

/** Is this set private? The same read, named for the block. */
export function isPrivateBoundarySet(dirPath, id) {
  return boundarySetAudience(dirPath, id) === "private";
}

/**
 * One set's receipt as the RELEASE machinery needs it: its title, its audience and the sha256 of the exact
 * bytes on disk. `null` when there is no receipt, when it cannot be read, or when it does not parse as this
 * set's own (`parseProvenance`). A set with no receipt has no digest, and a release is never written over,
 * or matched against, a digest nobody can show: that is how a changed receipt, a replaced file or a removed
 * set takes an older release out of service (fail closed).
 *
 * NO KEY and no network, like the rest of this module: it reads one confined file.
 *
 * @param {string|null} dirPath the project's boundaries folder
 * @param {string} id a boundary set id
 * @returns {{id: string, title: string, audience: "private"|null, digest: string}|null}
 */
export function boundarySetReceipt(dirPath, id) {
  if (!dirPath || !isBoundarySetId(id)) return null;
  let bytes;
  try {
    bytes = readConfinedFile(dirPath, boundaryFileNames(id).provenance, MAX_PROVENANCE_BYTES);
  } catch {
    return null;
  }
  let receipt;
  try {
    receipt = parseProvenance(bytes, id);
  } catch {
    return null;
  }
  return {
    id,
    title: receipt.title,
    audience: receipt.audience,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * The private boundary sets ONE RECIPE names, in recipe order, once each, with the title and the receipt
 * digest the owner is shown before choosing. A set judged private with no readable receipt (a tombstoned id,
 * a broken file) is listed with `title: null` and `digest: null`: it can be named, and it can never be
 * covered (there is nothing to pin). A recipe judged with no folder at all (`dirPath` null) makes every set
 * it names private, exactly as `privateSetInRecipe` does.
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @param {string|null} dirPath the project's boundaries folder
 * @returns {{id: string, title: string|null, digest: string|null}[]}
 */
export function privateSetsInRecipe(recipe, dirPath) {
  const found = [];
  for (const id of recipeSetIdsInOrder(recipe)) {
    if (dirPath != null && dirPath !== "") {
      if (boundarySetAudience(dirPath, id) !== "private") continue;
    }
    const receipt = boundarySetReceipt(dirPath, id);
    found.push({
      id,
      title: receipt && receipt.title ? receipt.title : null,
      digest: receipt && receipt.digest ? receipt.digest : null,
    });
  }
  return found;
}

/**
 * The first private boundary set one recipe's map blocks name (a `layered_map` layer or frame set, or a
 * `choropleth`'s set), or null when none of them is private. FAIL CLOSED: no readable recipe is no layers
 * (the caller checks its own recipe), and a set whose receipt cannot be read counts as private.
 *
 * @param {{blocks?: object[]}|null} recipe a parsed `reports.recipe_json`
 * @param {string|null} dirPath the project's boundaries folder (null: nothing can be read, so every named
 *   set is treated as private)
 * @returns {string|null} the set id
 */
export function privateSetInRecipe(recipe, dirPath) {
  for (const id of recipeSetIdsInOrder(recipe)) {
    if (dirPath == null || !dirPath) return id;
    if (boundarySetAudience(dirPath, id) === "private") return id;
  }
  return null;
}