/**
 * The add-on broker's door guard (design D3b): `/addon-bot/:id/mcp`, the HTTP MCP endpoint a contained
 * bot calls to use ONE installed add-on, which then runs host-side under the add-on wall (broker.js).
 * Host-only: imported by the gateway boot alone, never by anything a bot can load.
 *
 * Mirrors coreBotDoorMountAuth (core-bot-doors.js). Every request, `initialize` or not, re-runs the
 * whole chain, so a definition change refuses the NEXT call. It stops at the first refusal:
 *   1. a bearer of the add-on door's OWN path-scoped family, valid for this exact path (401);
 *   2. a signed `addon` actor over (bot, `<addonId>|<thread>`, gateway) whose add-on id equals the
 *      path's (401), with a bounded, control-free thread;
 *   3. the instance flag (404);
 *   4. the bot's VERIFIED definition, enabled, opted in with `addon_broker: true` (403);
 *   5. the definition selects this add-on in `tools.crow_mcp` (403); which of its tools it selects
 *      (all for a bare `<id>`, else the `<id>/<tool>` names) rides on the caller, and the
 *      pass-through lists and calls only those;
 *   6. a credential-carrying add-on needs an explicit grant (403);
 *   7. the add-on is a local stdio entry (404).
 * Identity, project and display name come from the verified row, never from the request. A refusal
 * body is fixed text: it never echoes a header, the token or an error from anywhere.
 *
 * The relay origin (isRelayedSocket) is the EXPECTED caller here and is not refused; Funnel traffic
 * is refused by the gateway's own middleware before any mount.
 */
import { statSync } from "node:fs";
import { join } from "node:path";
import { createDbClient } from "../../db.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { isLegacyConfiguredAddon } from "../services/legacy-sources.js";
import { readVerifiedBotDef } from "../../shared/bot-def-store.js";
import {
  ADDON_ID_RE, addonBrokerFlagOn, decodeAddonThread, defOptsIntoAddonBroker, defGrantsAddon,
} from "../../shared/addon-broker-flag.js";
import { verifyAddonActorSig } from "../../../scripts/pi-bots/actor-sig.mjs";
import { loadEnv } from "../../../scripts/server-registry.js";
import { ADDON_BOT_TOKEN, ADDON_BOT_PATH_RE, localOperatorAuth } from "../local-token.js";
import { carriesCredentials } from "./policy.js";
import { defaultReadEntry } from "./broker.js";
import { refusal } from "../../shared/refusal.js";

export const ADDON_BOT_ACTOR_KIND = "addon";
export const ADDON_BOT_TOKEN_SCOPE = "addon-bot";
export const ADDON_BOT_PREFIX = "/addon-bot/:id";

/** The refusal messages the calling bot reads (and nothing else). */
export const ADDON_MSG_UNAVAILABLE = "This add-on is not available to this bot.";
// #73 step 3 (audit item 8): the three gates the bot's owner can change say which one, and where. Fixed
// text: no add-on id, bot name or anything else from the request or the definition. Model-facing.
export const ADDON_MSG_NOT_OPTED = refusal({ what: "Add-on refused", why: "this bot does not run add-ons outside its sandbox",
  next: "the owner can turn on Bot Builder › Advanced › \"Run this bot's add-ons outside its sandbox\"" });
export const ADDON_MSG_NOT_SELECTED = refusal({ what: "Add-on refused", why: "this add-on is not selected for this bot",
  next: "ask the owner to add it in Bot Builder › Abilities" });
export const ADDON_MSG_NO_GRANT = refusal({ what: "Add-on refused", why: "this add-on uses the owner's account, and this bot has no grant for it",
  next: "the owner can allow it in Bot Builder › Abilities, with \"Let <this bot> use your <add-on> account\"" });
export const ADDON_MSG_BUSY = "This add-on is busy. Try again in a moment.";
export const ADDON_MSG_STOPPED = "This add-on stopped. Try again later.";

const THREAD_MAX = 256;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function headerValue(headers, name) {
  const value = headers ? headers[name] : undefined;
  const first = Array.isArray(value) ? value[0] : value;
  return first == null ? null : String(first);
}

function bearerOf(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

function unauthorized(res) {
  res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
}

function refuse(res, status, message = ADDON_MSG_UNAVAILABLE) {
  res.status(status).json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } });
}

function threadUsable(threadId) {
  return typeof threadId === "string" && threadId.length >= 1 && threadId.length <= THREAD_MAX && !CONTROL_RE.test(threadId);
}

/** Does the definition select this add-on in `tools.crow_mcp` (the id, or `<id>/…`)? */
export function defSelectsAddon(def, id) {
  const list = def?.tools?.crow_mcp;
  return Array.isArray(list) && list.some((s) => typeof s === "string" && (s === id || s.startsWith(`${id}/`)));
}

/**
 * The tools of this add-on the definition selects: null for the whole server (a bare `<id>` entry),
 * else exactly the `<id>/<tool>` names (sorted, unique). The door enforces it on every request.
 */
export function selectedAddonTools(def, id) {
  const list = def?.tools?.crow_mcp;
  if (!Array.isArray(list)) return [];
  if (list.some((s) => s === id)) return null;
  const prefix = `${id}/`;
  const names = list.filter((s) => typeof s === "string" && s.startsWith(prefix) && s.length > prefix.length).map((s) => s.slice(prefix.length));
  return [...new Set(names)].sort();
}

export function localStdio(entry) {
  if (!entry || typeof entry !== "object") return false;
  const tr = String(entry.transport || "stdio").toLowerCase();
  return tr !== "http" && tr !== "satellite";
}

function realDirExists(dir) {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

/** The owner tag a door session is recorded under: the whole verified tuple, add-on included. */
export function addonSessionOwner({ botId, threadId, addonId, projectId }) {
  return JSON.stringify([botId, threadId, addonId, projectId ?? null]);
}

/**
 * @param {{createDb?: Function, validateToken?: (req: object, token: string) => Promise<boolean>,
 *   verifyActor?: Function, readDef?: Function, readEntry?: (id: string) => unknown,
 *   env?: object}} [deps]
 */
export function addonBotDoorAuth(deps = {}) {
  const createDb = typeof deps.createDb === "function" ? deps.createDb : createDbClient;
  const verifyActor = typeof deps.verifyActor === "function" ? deps.verifyActor : verifyAddonActorSig;
  const readDef = typeof deps.readDef === "function" ? deps.readDef : readVerifiedBotDef;
  const readEntry = typeof deps.readEntry === "function" ? deps.readEntry : defaultReadEntry();
  const env = deps.env || process.env;
  // The catalog's env sources (crow-server-catalog.mjs): the repo .env under the gateway's env.
  const isConfigured = typeof deps.isConfigured === "function"
    ? deps.isConfigured
    : (id, entry) => isLegacyConfiguredAddon(id, entry, undefined, { ...loadEnv(), ...env });
  const dirExists = typeof deps.dirExists === "function" ? deps.dirExists : realDirExists;
  const crowHome = typeof deps.crowHome === "string" && deps.crowHome ? deps.crowHome : null;

  return async (req, res, next) => {
    // The path's add-on id first, before any token, database or broker access.
    const pathId = typeof req.params?.id === "string" ? req.params.id : "";
    if (!ADDON_ID_RE.test(pathId)) return refuse(res, 404);

    const token = bearerOf(req);
    if (!token) return unauthorized(res);

    const fullPath = `${req.baseUrl || ""}${req.path || ""}`;
    const headers = req.headers || {};
    const kind = headerValue(headers, "x-crow-actor-kind");
    const botId = headerValue(headers, "x-crow-actor-id");
    const rawThread = headerValue(headers, "x-crow-actor-thread");
    const gatewayType = headerValue(headers, "x-crow-actor-gateway");
    const sig = headerValue(headers, "x-crow-actor-sig");

    let db = null;
    const openDb = () => (db ||= createDb());
    try {
      let valid = false;
      try {
        if (typeof deps.validateToken === "function") valid = (await deps.validateToken(req, token)) === true;
        else valid = ADDON_BOT_PATH_RE.test(fullPath) && (await ADDON_BOT_TOKEN.validate(openDb(), token)) === true;
      } catch {
        valid = false;
      }
      if (!valid) return unauthorized(res);

      let decoded = null;
      let signed = false;
      try {
        decoded = decodeAddonThread(rawThread);
        signed = kind === ADDON_BOT_ACTOR_KIND && Boolean(botId) && Boolean(sig)
          && decoded !== null && decoded.addonId === pathId && threadUsable(decoded.threadId)
          && verifyActor({ botId, addonId: decoded.addonId, threadId: decoded.threadId, gatewayType, sig }) === true;
      } catch {
        signed = false;
      }
      if (!signed) return unauthorized(res);

      if (!addonBrokerFlagOn(env)) return refuse(res, 404);

      // The identity and scope come from the VERIFIED definition, never from the request.
      let read = null;
      try { read = await readDef(openDb(), botId); } catch { read = null; }
      if (!read || read.ok !== true) {
        if (read && read.reason && read.reason !== "unknown-bot") {
          console.warn(`[bot-def] ${botId} settings could not be verified (${read.reason}); the add-on door refused it`);
        }
        return refuse(res, 403);
      }
      if (Number(read.row?.enabled) !== 1) return refuse(res, 403);
      if (!defOptsIntoAddonBroker(read.def)) return refuse(res, 403, ADDON_MSG_NOT_OPTED);
      if (!defSelectsAddon(read.def, pathId)) return refuse(res, 403, ADDON_MSG_NOT_SELECTED);
      if (carriesCredentials(pathId) && !defGrantsAddon(read.def, pathId)) return refuse(res, 403, ADDON_MSG_NO_GRANT);

      let entry = null;
      try { entry = await readEntry(pathId); } catch { entry = null; }
      if (!localStdio(entry)) return refuse(res, 404);
      // The same "starts Crow-wide" check the catalog uses, and an install folder that is really there.
      let startable = false;
      try {
        startable = isConfigured(pathId, entry) === true
          && dirExists(typeof entry.cwd === "string" && entry.cwd ? entry.cwd : join(crowHome || resolveCrowHome(), "bundles", pathId));
      } catch { startable = false; }
      if (!startable) return refuse(res, 404);

      // One session id source per request: a header AND a query id could name two different sessions.
      if (headerValue(headers, "mcp-session-id") && typeof req.query?.sessionId === "string") return unauthorized(res);

      const claims = {
        botId,
        botName: typeof read.row?.display_name === "string" && read.row.display_name ? read.row.display_name : botId,
        threadId: decoded.threadId,
        addonId: pathId,
        projectId: read.row?.project_id == null ? null : Number(read.row.project_id),
        // null = every tool (whole-server selection); else exactly these tool names.
        allowedTools: selectedAddonTools(read.def, pathId),
      };
      req.localTokenAuth = { token: "local-mcp", scope: ADDON_BOT_TOKEN_SCOPE };
      req.auth = { ...localOperatorAuth(ADDON_BOT_TOKEN_SCOPE, claims), clientId: addonSessionOwner(claims) };
      return next();
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}
