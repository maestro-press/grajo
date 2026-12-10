/**
 * Box for bots (phase 3): the door at `/box-files-bot/mcp` — the owner's own Box tools, served by the
 * gateway to a bot the OWNER granted Box, with that bot as the server's frozen base actor.
 *
 * WHY A DOOR. A contained bot has no Box credential of its own and must never read the owner's
 * (`<CROW_HOME>/secrets/box-files.json` holds the app secret and the refresh token). So the gateway
 * runs the very same server factory the owner's `/box-files` mount runs (`createBoxFilesServer`,
 * `../box-files/mcp.js`) and hands it a BOT base actor plus the bot's folder scope, re-read from the
 * verified definition on every call. `/box-files` itself stays an OWNER mount and is never a door.
 *
 * THREE CREDENTIALS, ALL REQUIRED (the guard below, installed by `boot/mcp-mounts.js` in front of the
 * mount, exactly as the sharing, reports and core-door guards are):
 *
 *   1. a bearer of the door's OWN path-scoped family (`BOX_FILES_BOT_TOKEN`, `../local-token.js`),
 *      rotated at boot only while the flag is on and accepted on this door's `(mcp|sse|messages)`
 *      paths only. The guard validates it itself, so no other family — not the operator's full local
 *      token, not another door's, not a peer's bearer — opens it. A BOT's relayed socket is EXPECTED
 *      (a contained bot arrives through its egress relay) and is never refused for that reason: that is
 *      the whole point of the door. A WALLED ADD-ON's relay mark is a different caller entirely and is
 *      refused here (`isAddonRelayAddr`), 403, the same fixed refusal as everything else.
 *   2. a signed actor of the door's own kind, `box-files` (`scripts/pi-bots/actor-sig.mjs`) over
 *      (bot, thread, gateway), with its own MAC domain.
 *   3. the bot's VERIFIED definition (`readVerifiedBotDef`) carrying the owner's grant — strictly
 *      `box_files.grant === true` — and an enabled row, and the instance flag `CROW_BOT_BOX_FILES` on.
 *      A definition that does not verify (changed outside Crow, its MAC gone, an unknown bot) is
 *      refused 403, as is one that never got the grant.
 *
 * WHAT A BOT GETS. The whole Box tool surface, with two differences from the owner's mount: the folder
 * SCOPE (`./scope.js`: everything is judged against the granted folders, re-read per call) and the
 * staging requester (`requested_by: {kind:"bot", id}`, `tainted: true`), so the owner's card says who
 * asked and every write stays a proposal. A bot's Box reads are also capped lower (5 MB per download)
 * and every Box JSON page is byte-capped for both kinds of caller.
 *
 * HOST-ONLY: imported by the gateway's boot and by tests. Nothing bot-reachable imports this module.
 */
import { createDbClient } from "../../db.js";
import { readVerifiedBotDef } from "../../shared/bot-def-store.js";
import { BOX_FILES_BOT_TOKEN, localOperatorAuth } from "../local-token.js";
import { boxFilesBotFlagOn, boxFilesFolders, boxFilesGranted } from "../../shared/box-files-bot-flag.js";
import { verifyBoxFilesActorSig } from "../../../scripts/pi-bots/actor-sig.mjs";
import { isAddonRelayAddr, isRelayedSocket } from "../../shared/bot-doors.js";
import { currentCaller } from "../caller-context.js";
import { createBoxFilesServer } from "./mcp.js";

/** The mount prefix, and the one path a bot config names. */
export const BOX_FILES_BOT_MCP_PREFIX = "/box-files-bot";
export const BOX_FILES_BOT_DOOR_PATH = "/box-files-bot/mcp";

/** The actor-signature kind, and the token scope a request carries once the guard admitted it. */
export const BOX_FILES_BOT_ACTOR_KIND = "box-files";
export const BOX_FILES_BOT_TOKEN_SCOPE = "box-files-bot";

/** The owner tag a door session is recorded under (routes/mcp.js stores `req.auth.clientId`). */
export function boxFilesBotSessionOwner({ botId, threadId, gatewayType, relayed }) {
  return `box-files-bot:${JSON.stringify([botId, threadId ?? null, gatewayType ?? null, relayed === true])}`;
}

/* --------------------------------------------------------------------- mount guard */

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

function forbidden(res) {
  res.status(403).json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "forbidden" } });
}

/**
 * The auth wrapper `boot/mcp-mounts.js` installs in front of `mountMcpServer(app, "/box-files-bot", …)`.
 *
 * A request is admitted when ALL hold: its bearer is a live token of this door's own family; the actor
 * headers carry the `box-files` kind, a bot id and a signature over (bot, thread, gateway) that
 * verifies; the bot's definition verifies, carries the owner's grant and is enabled; and the instance
 * flag is on. A token or signature failure is 401; a verified bot without the grant (or a definition
 * that does not verify, or the flag being off) is 403.
 *
 * @param {{createDb?: Function, validateToken?: (req: object, token: string) => Promise<boolean>,
 *   verifyActor?: Function, readDef?: (db: object, botId: string) => Promise<object>, env?: object}} [deps]
 * @returns {(req: object, res: object, next: Function) => Promise<unknown>}
 */
export function boxFilesBotMountAuth(deps = {}) {
  const createDb = typeof deps.createDb === "function" ? deps.createDb : createDbClient;
  const verifyActor = typeof deps.verifyActor === "function" ? deps.verifyActor : verifyBoxFilesActorSig;
  const readDef = typeof deps.readDef === "function" ? deps.readDef : readVerifiedBotDef;
  const envOf = () => (deps.env && typeof deps.env === "object" ? deps.env : process.env);

  return async (req, res, next) => {
    const token = bearerOf(req);
    if (!token) return unauthorized(res);
    // The ADD-ON relay mark is a walled add-on's socket, never a bot's: this door serves bots only. Both
    // marks are relayed (`isRelayedSocket`), so the add-on's is refused by name rather than inferred.
    let addonMarked = false;
    try { addonMarked = isAddonRelayAddr(req?.socket?.remoteAddress) === true; } catch { addonMarked = false; }
    if (addonMarked) return forbidden(res);
    // A paired peer's bearer is its own authority, never this instance's bot door (it cannot validate
    // against this family anyway; this is the explicit half of the same rule).
    if (req.instanceAuth?.instance) return unauthorized(res);

    const headers = req.headers || {};
    const kind = headerValue(headers, "x-crow-actor-kind");
    const botId = headerValue(headers, "x-crow-actor-id");
    const threadId = headerValue(headers, "x-crow-actor-thread");
    const gatewayType = headerValue(headers, "x-crow-actor-gateway");
    const sig = headerValue(headers, "x-crow-actor-sig");

    let db = null;
    const openDb = () => (db ||= createDb());
    try {
      let valid = false;
      try {
        if (typeof deps.validateToken === "function") valid = (await deps.validateToken(req, token)) === true;
        else valid = (await BOX_FILES_BOT_TOKEN.validate(openDb(), token)) === true;
      } catch {
        valid = false;
      }
      if (!valid) return unauthorized(res);

      let signed = false;
      try {
        signed = kind === BOX_FILES_BOT_ACTOR_KIND && Boolean(botId) && Boolean(sig)
          && verifyActor({ botId, threadId, gatewayType, sig }) === true;
      } catch {
        signed = false;
      }
      if (!signed) return unauthorized(res);

      // The rollout flag, and the identity and scope from the VERIFIED definition, never the request.
      if (!boxFilesBotFlagOn(envOf())) return forbidden(res);
      let read = null;
      try {
        read = await readDef(openDb(), botId);
      } catch {
        read = null;
      }
      if (!read || read.ok !== true) {
        if (read && read.reason && read.reason !== "unknown-bot") {
          console.warn(`[bot-def] ${botId} settings could not be verified (${read.reason}); the box-files door refused it`);
        }
        return forbidden(res);
      }
      if (!boxFilesGranted(read.def)) return forbidden(res);
      if (Number(read.row?.enabled) !== 1) return forbidden(res);

      const relayed = isRelayedSocket(req?.socket);
      const claims = {
        botId,
        threadId: threadId || null,
        gatewayType: gatewayType || null,
        projectId: read.row?.project_id == null ? null : Number(read.row.project_id),
        relayed,
        // As admitted. Every call re-reads the grant (boxFilesBotReadScope), so a grant the owner
        // removes takes effect on the next call, not at the next spawn.
        folders: boxFilesFolders(read.def),
      };
      const owner = boxFilesBotSessionOwner(claims);

      req.localTokenAuth = { token: "local-mcp", scope: BOX_FILES_BOT_TOKEN_SCOPE };
      req.auth = { ...localOperatorAuth(BOX_FILES_BOT_TOKEN_SCOPE, claims), clientId: owner };
      return next();
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}

/* ------------------------------------------------------------------- caller context */

/** The claims a door guard pinned on this request, for this door's scope only; else null. */
function claimsFor(req) {
  const extra = req?.auth?.extra;
  if (!extra || extra.tokenScope !== BOX_FILES_BOT_TOKEN_SCOPE) return null;
  const botId = typeof extra.botId === "string" ? extra.botId.trim() : "";
  if (!botId) return null;
  return extra;
}

/**
 * The caller context this door's mount runs its handlers in (`mountMcpServer`'s `callerFor`): the
 * verified bot, never the owner. A request the guard did not admit has no caller at all, and the
 * server factory then refuses to build.
 */
export function boxFilesBotCaller(req) {
  const c = claimsFor(req);
  if (!c) return { caller: null, peer: false, crossHost: false, botId: null, doorScope: null };
  return {
    caller: `bot:${c.botId}`,
    botId: c.botId,
    threadId: c.threadId ?? null,
    gatewayType: c.gatewayType ?? null,
    projectId: c.projectId ?? null,
    relayed: c.relayed === true,
    folders: Array.isArray(c.folders) ? c.folders : [],
    peer: false,
    crossHost: false,
    doorScope: BOX_FILES_BOT_TOKEN_SCOPE,
  };
}

/** The verified bot this server is being built for, from the caller context; throws without one. */
function doorBot(caller = currentCaller()) {
  if (!caller || caller.doorScope !== BOX_FILES_BOT_TOKEN_SCOPE || typeof caller.botId !== "string" || !caller.botId) {
    throw new Error("a box-files bot door server is built only for a request its guard admitted");
  }
  return { actor: Object.freeze({ kind: BOX_FILES_BOT_ACTOR_KIND, id: caller.botId, botSession: true }) };
}

/**
 * The per-call scope reader: re-reads the VERIFIED definition and answers the folders it grants. Every
 * tool call goes through it, so a grant the owner narrows (or removes) applies to the very next call —
 * and a definition that no longer verifies refuses the call outright.
 *
 * @param {{botId: string, createDb?: Function, readDef?: Function}} o
 * @returns {() => Promise<{ok: boolean, folders: string[]}>}
 */
export function boxFilesBotReadScope({ botId, createDb = createDbClient, readDef } = {}) {
  const effectiveRead = typeof readDef === "function" ? readDef : readVerifiedBotDef;
  return async () => {
    let db = null;
    try {
      db = createDb();
      const read = await effectiveRead(db, botId);
      if (!read || read.ok !== true || !boxFilesGranted(read.def) || Number(read.row?.enabled) !== 1) return { ok: false, folders: [] };
      return { ok: true, folders: boxFilesFolders(read.def) };
    } catch {
      return { ok: false, folders: [] };
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}

/**
 * Build the Box server for the bot the door's guard verified (read from the caller context).
 *
 * `verifyActor` is the door's own credential, checked by the MOUNT GUARD and never here; boot names it
 * on this factory so the mount reads as a SIGNED bot door in `boot/mcp-mounts.js` (the owner-mount
 * audit classifies every mount by that name).
 *
 * @param {{instructions?: string, verifyActor?: Function, createServer?: Function, caller?: object,
 *   createDb?: Function, readDef?: Function, client?: object, crowHome?: string|Function,
 *   notify?: Function, dbPath?: string}} [options]
 */
export function createBoxFilesBotServer(options = {}) {
  if (options.verifyActor !== undefined && typeof options.verifyActor !== "function") {
    throw new TypeError("createBoxFilesBotServer: verifyActor must be the door's actor verifier (the mount guard runs it)");
  }
  const { actor } = doorBot(options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createBoxFilesServer;
  const readScope = boxFilesBotReadScope({
    botId: actor.id,
    createDb: typeof options.createDb === "function" ? options.createDb : () => createDbClient(options.dbPath),
    readDef: options.readDef,
  });
  const serverOptions = {
    ...(options.client ? { client: options.client } : {}),
    writeTools: true,
    taskTools: true,
    bot: { actor, readScope },
    ...(options.limiter ? { limiter: options.limiter } : {}),
    ...(options.crowHome ? { crowHome: options.crowHome } : {}),
    ...(options.notify !== undefined ? { notify: options.notify } : {}),
  };
  if (build) return build(serverOptions);
  // The real factory, imported lazily so this module's own import graph stays small (and so a test can
  // inject a factory without loading the Box client).
  return import("./mcp.js").then(({ createBoxFilesServer }) => createBoxFilesServer(serverOptions));
}