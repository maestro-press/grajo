/**
 * Reviewed bot doors for add-on BROKER children (design D3b, studio bot door).
 *
 * An owner's walled add-on child gets its add-on door token from `addon-doors.js`: ONE token hash
 * per add-on id, owner authority. A broker child (one bot, one thread, one add-on, one project)
 * never touches that slot (review I1). An add-on listed in `BROKER_DOOR_ADDONS` instead gets a
 * token of its own, minted here at the broker spawn and kept in a SEPARATE store:
 *
 *  - the token is 32 random bytes as hex; only its sha256 is kept, in this process's memory, with
 *    the child's fixed actor (bot id, display name, thread, add-on id, project id);
 *  - one live token per broker child key (bot, thread, add-on, project): a re-mint for the same
 *    key replaces the earlier one, and the child's close clears its own token only;
 *  - it admits ONLY the exact method + path shapes listed for that add-on (one plain id segment
 *    where a `:id` is written, never a prefix), and only together with the add-on relay's mark
 *    (the route guard checks the mark first);
 *  - a route handler takes the actor from `validateBrokerDoorToken`'s answer, never from the
 *    request, and scopes to the actor's project.
 *
 * Code-held policy: adding an add-on or a route here is a reviewed change. Studio's seven agent
 * routes were reviewed 2026-11-28 (the private engineering notes): song list/create, snapshot,
 * history, command, undo, redo, all scoped to the bot's home project by the studio web layer.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

/** Add-on id -> the exact routes a broker child's token admits (`:id` = one plain segment). */
export const BROKER_DOOR_ADDONS = deepFreeze({
  studio: [
    { method: "GET", path: "/api/studio/agent/songs" },
    { method: "POST", path: "/api/studio/agent/songs" },
    { method: "GET", path: "/api/studio/agent/songs/:id/snapshot" },
    { method: "GET", path: "/api/studio/agent/songs/:id/history" },
    { method: "POST", path: "/api/studio/agent/songs/:id/command" },
    { method: "POST", path: "/api/studio/agent/songs/:id/undo" },
    { method: "POST", path: "/api/studio/agent/songs/:id/redo" },
  ],
});

const TOKEN_RE = /^[0-9a-f]{64}$/;
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
const BOT_ID_RE = /^[A-Za-z0-9._@:-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * hash(hex) -> frozen claims. One map per PROCESS (panel code reaches this file through
 * `appImport`, and a second module instance must see the tokens the gateway minted).
 */
const STORE_KEY = Symbol.for("crow.addonBrokerDoorTokens");
const store = globalThis[STORE_KEY] instanceof Map ? globalThis[STORE_KEY] : (globalThis[STORE_KEY] = new Map());

const sha256hex = (text) => createHash("sha256").update(String(text)).digest("hex");

/** Whether `id` has a reviewed broker door set. */
export function isBrokerDoorAddon(id) {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(BROKER_DOOR_ADDONS, id);
}

/** A target a door may be judged on: one leading `/`, none of the rewrite shapes. */
function safePath(path) {
  if (typeof path !== "string" || path === "" || path[0] !== "/" || path[1] === "/") return false;
  if (path.includes("//") || path.includes("..") || path.includes("%")) return false;
  if (path.includes("\\") || path.includes("?") || path.includes("#")) return false;
  return !/[\u0000- \u007f]/.test(path);
}

function routeAllows(id, method, path) {
  if (!isBrokerDoorAddon(id) || typeof method !== "string" || !safePath(path)) return false;
  const wanted = method.toUpperCase();
  const got = path.split("/");
  for (const entry of BROKER_DOOR_ADDONS[id]) {
    if (entry.method !== wanted) continue;
    const want = entry.path.split("/");
    if (want.length !== got.length) continue;
    let ok = true;
    for (let i = 0; i < want.length && ok; i++) {
      ok = want[i] === ":id" ? SEGMENT_RE.test(got[i]) : want[i] === got[i];
    }
    if (ok) return true;
  }
  return false;
}

/** Labels the dashboard shows for a person, never for a bot (compared case-insensitively). */
const PERSON_LABELS = new Set(["you", "owner", "operator"]);

/**
 * The label a bot's Studio edits carry: the definition's display name with every control and
 * bidi formatting character removed (C0, DEL, C1, U+200E/200F, U+202A-202E, U+2066-2069),
 * trimmed and capped at 80. An empty result, or one that reads as the person ("you", "owner",
 * "operator", any case), is the bot id instead, so a bot can never pass for the operator.
 * (The owner's own display name is not readable from this module; the fixed words cover the
 * labels the dashboard uses for the person.)
 */
function safeBotLabel(raw, botId) {
  const text = typeof raw === "string" ? raw : "";
  // eslint-disable-next-line no-control-regex
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim().slice(0, 80).trim();
  if (cleaned === "" || PERSON_LABELS.has(cleaned.toLowerCase())) return botId;
  return cleaned;
}

function claimsKey({ botId, threadId, addonId, projectId }) {
  return JSON.stringify([botId, threadId, addonId, projectId]);
}

/**
 * Mint one broker child's token. Returns the token (the caller hands it to the child on a
 * read-only fd and never logs it).
 *
 * @param {string} addonId - must be in BROKER_DOOR_ADDONS
 * @param {{botId: string, botName?: string, threadId: string, projectId: number|null}} actor
 * @throws when the add-on has no broker door set or the actor is not usable
 */
export function mintBrokerDoorToken(addonId, actor) {
  if (!isBrokerDoorAddon(addonId)) throw new Error("no broker door set for this add-on id");
  const botId = actor?.botId;
  const threadId = actor?.threadId;
  if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) throw new Error("the broker door actor is not usable");
  if (typeof threadId !== "string" || threadId.length < 1 || threadId.length > 256 || CONTROL_RE.test(threadId)) {
    throw new Error("the broker door actor is not usable");
  }
  const rawProject = actor?.projectId;
  const projectId = rawProject == null ? null : Number(rawProject);
  if (projectId !== null && !(Number.isInteger(projectId) && projectId > 0)) throw new Error("the broker door actor is not usable");
  const botName = safeBotLabel(actor?.botName, botId);
  const claims = Object.freeze({ addonId, botId, botName, threadId, projectId });
  const key = claimsKey(claims);
  // One live token per broker child key: a re-mint replaces the earlier one. A re-mint for the
  // same child key therefore REVOKES the previous child's token, so two overlapping children for
  // one key (a respawn racing a close) cost availability only, never authority: the older child's
  // calls are refused, and no token ever names a different actor.
  for (const [hash, held] of store) if (claimsKey(held) === key) store.delete(hash);
  const token = randomBytes(32).toString("hex");
  store.set(sha256hex(token), claims);
  return token;
}

/** The held claims whose hash equals `token`'s, compared in constant time; else null. */
function heldFor(token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const digest = Buffer.from(sha256hex(token), "hex");
  let found = null;
  for (const [hash, claims] of store) {
    const held = Buffer.from(hash, "hex");
    if (held.length === digest.length && timingSafeEqual(held, digest)) found = { hash, claims };
  }
  return found;
}

/** Forget this token (a child's close). Only the token itself can clear itself. */
export function clearBrokerDoorToken(token) {
  try {
    const found = heldFor(token);
    if (found) store.delete(found.hash);
  } catch { /* nothing to clear */ }
}

/**
 * The fixed actor of a live broker token, when it was minted for `addonId` AND `method` + `path`
 * is one of that add-on's broker routes; null for anything else (and every throw).
 *
 * @returns {Readonly<{addonId: string, botId: string, botName: string, threadId: string,
 *   projectId: number|null}>|null}
 */
export function validateBrokerDoorToken(token, addonId, method, path) {
  try {
    if (!isBrokerDoorAddon(addonId)) return null;
    const found = heldFor(token);
    if (!found || found.claims.addonId !== addonId) return null;
    return routeAllows(addonId, method, path) ? found.claims : null;
  } catch {
    return null;
  }
}

/** The relay's predicate for one broker child: `(url, method) => boolean` (the query is dropped). */
export function brokerDoorPredicateFor(addonId) {
  return (url, method) => {
    try {
      if (typeof url !== "string" || url === "" || url[0] !== "/") return false;
      const q = url.indexOf("?");
      return routeAllows(addonId, method, q < 0 ? url : url.slice(0, q));
    } catch {
      return false;
    }
  };
}

/** Test seam: how many broker tokens are live. */
export function liveBrokerDoorTokenCount() {
  return store.size;
}
