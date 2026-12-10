/**
 * Box for bots, phase 3: the rollout switch and the per-bot GRANT — a leaf module, no imports, so
 * the gateway's door guard (servers/gateway/box-files/bot-door.js), the bot catalog
 * (scripts/pi-bots/crow-server-catalog.mjs, which also runs in bot-host processes) and the signer
 * (scripts/pi-bots/actor-sig.mjs) all read ONE rule.
 *
 * Two halves, BOTH required before a bot reaches Box:
 *
 *   1. the process env `CROW_BOT_BOX_FILES` is on ("1", "true", "on" or "yes"; off when unset) —
 *      the instance-wide flag, off by default;
 *   2. the bot's definition carries `box_files: { grant: true, folders: ["<id>", …] }` — the
 *      owner's grant. The definition is MAC'd (servers/shared/bot-def-mac.js), so only the owner's
 *      own writes can set it, and the door re-reads it from the VERIFIED definition before it admits
 *      a call. The folders are Box's numeric folder ids: at most 20, never "0" (Box's root is not a
 *      folder a bot may be granted), in the owner's own order.
 *
 * A granted bot sees NOTHING until the owner picks at least one folder (the owner's decision, Q2):
 * `folders: []` is a valid grant whose every call is refused.
 *
 * Un-granting CLEARS the folders; re-granting starts again with none. `normalizeBoxFilesGrant` is
 * the one rule both the page's save and a reader use, so the stored shape has one spelling.
 *
 * Either half off: the door is not mounted at all, and a bot's Box block is never emitted.
 */

/** The env name of the instance-wide flag. */
export const BOX_FILES_BOT_ENV = "CROW_BOT_BOX_FILES";

/** The per-bot grant, a top-level field of the bot definition. */
export const BOX_FILES_DEF_KEY = "box_files";

/** How many folders one grant may name. */
export const BOX_FILES_MAX_FOLDERS = 20;

/**
 * A Box folder id as it may be stored and used: a decimal string. Box's root is "0", which is
 * deliberately NOT a folder a bot may be granted, so a leading zero never appears here.
 */
export const BOX_FOLDER_ID_RE = /^[1-9][0-9]{0,19}$/;

/** Is the instance-wide flag on in this env? Off for anything but an explicit yes. */
export function boxFilesBotFlagOn(env = process.env) {
  const raw = env && typeof env === "object" ? env[BOX_FILES_BOT_ENV] : undefined;
  if (typeof raw !== "string") return false;
  return ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
}

function isObj(def) {
  return !!def && typeof def === "object" && !Array.isArray(def);
}

/** The grant half of the key, or null when the definition carries none this module can read. */
function grantOf(def) {
  if (!isObj(def)) return null;
  const value = def[BOX_FILES_DEF_KEY];
  return isObj(value) ? value : null;
}

/** Does this definition carry the owner's grant? Strictly the boolean `true`. */
export function boxFilesGranted(def) {
  const grant = grantOf(def);
  return !!grant && grant.grant === true;
}

/**
 * The folder ids a definition grants, in the owner's order: numeric, never "0", de-duplicated and
 * capped at `BOX_FILES_MAX_FOLDERS`. A definition whose grant is not exactly `true` grants NONE —
 * un-granting clears the folders in the reader too, so a stale list can never leak access.
 */
export function boxFilesFolders(def) {
  if (!boxFilesGranted(def)) return [];
  const raw = grantOf(def).folders;
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    const id = typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0
      ? String(entry)
      : (typeof entry === "string" ? entry.trim() : "");
    if (!BOX_FOLDER_ID_RE.test(id)) continue;
    if (out.includes(id)) continue;
    out.push(id);
    if (out.length >= BOX_FILES_MAX_FOLDERS) break;
  }
  return out;
}

/** Both halves: the flag is on AND the definition carries the grant. */
export function boxFilesRequested(def, env = process.env) {
  return boxFilesBotFlagOn(env) && boxFilesGranted(def);
}

/**
 * The one stored shape of the key, for a writer: `{grant, folders}`. A grant that is not exactly
 * `true` is stored as `{grant: false, folders: []}` — un-granting clears the folders, and
 * re-granting starts again with none.
 */
export function normalizeBoxFilesGrant(value) {
  if (!isObj(value) || value.grant !== true) return { grant: false, folders: [] };
  return { grant: true, folders: boxFilesFolders({ [BOX_FILES_DEF_KEY]: { grant: true, folders: value.folders } }) };
}