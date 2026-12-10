/**
 * The core bot doors (design D2): the memory and project tools served BY THE GATEWAY to a bot, at
 * `/memory-bot/mcp` and `/projects-bot/mcp` — never `/memory` or `/projects`, which stay the owner's
 * surfaces and are deliberately not bot doors.
 *
 * WHY. A contained bot used to run `crow-memory` and `crow-projects` as stdio children INSIDE its
 * sandbox, with crow.db bound read-write. Identity in a stdio child is env-only, so a bot that can
 * rewrite its child's env (or spawn the server itself) is indistinguishable from the owner. Through
 * these doors the bot never opens the database for those tools: the gateway runs the very same
 * server factories (`createMemoryServer`, `createProjectServer`) with a BOT base actor it verified
 * itself, so every existing bot rule in those servers — the share gate
 * (servers/shared/project-share-scope.js), the owner-only schedule, notification and context rules,
 * the workspace file rules — applies with an identity the bot cannot choose. (Removing the database
 * bind is a later step; until then the doors narrow what a bot does through these tools, and the
 * stdio path stays available behind the rollout flag.)
 *
 * THE STORAGE DOOR (backlog 129) is the same shape for `crow-storage` at `/storage-bot/mcp`: it runs
 * `createStorageServer` in the gateway, so a contained bot needs no crow.db for the file tools — and
 * it runs with the instance's BOT-SCOPED storage key (`<CROW_HOME>/secrets/bot-storage.json`, read
 * here and handed to the server's `options.s3` seam), NEVER this instance's ROOT storage credential,
 * which is exactly what the fd-pipe hydration gives a stdio child today. That key is shared by every
 * bot on the host (scripts/ops/minio-bot-storage.sh provisions one per instance, path-scoped to
 * `projects/*`, `bots/*`, `studio/*` and `sunvox-studio/*`), so the isolation between bots is the
 * GATEWAY's, never the credential's: the server is built per verified bot with that bot as its
 * frozen base actor, the file tools' by-row checks read `storage_files` under that bot's share
 * scope, and a project-less upload lands under `bots/<bot id>/`. Its own token family, its own signed
 * actor kind (`storage`), the same verified opt-in, and the same share gate as the other two: a
 * project upload lands in the bot's home project (or a project it holds a write share of) and the
 * bucket root is never written. No key file (or an unusable one) leaves every storage tool answering
 * the same "not configured" outcome the stdio child gives. The three SDXL background tools are NOT
 * built into the door's server (`backgroundTools: false`): they would make the GATEWAY call the image
 * service on the host's loopback and set the instance-wide background, for a bot that could reach
 * neither. The stdio child keeps them.
 *
 * THREE CREDENTIALS, ALL REQUIRED (the mount guard below, installed by boot/mcp-mounts.js in front of
 * each MCP mount exactly as the sharing and reports doors' guards are):
 *
 *   1. a bearer of the door's OWN path-scoped family (`MEMORY_BOT_TOKEN` / `PROJECTS_BOT_TOKEN` /
 *      `STORAGE_BOT_TOKEN`, servers/gateway/local-token.js), rotated at every boot while
 *      `CROW_BOT_CORE_DOORS` is on (`rotateFamilyTokensAtBoot`, servers/gateway/boot/mcp-mounts.js) and
 *      also minted once, flag or not, in the token-hmac conversion on the first boot after upgrade
 *      (servers/gateway/boot/token-hmac-settings.js, `BOOT_ROTATORS`), like the sync-bot and addon-bot
 *      tokens, and accepted on that door's `(mcp|sse|messages)` paths only. The guard validates it
 *      itself, so no other family — not the operator's full local token, not another door's token,
 *      not a peer's bearer — opens a door;
 *   2. a signed actor of the door's own kind (`memory` / `projects` / `storage`,
 *      scripts/pi-bots/actor-sig.mjs) over (bot, thread, gateway), with its own MAC domain so no
 *      other door's signature replays here, nor this one there;
 *   3. the bot's VERIFIED definition (servers/shared/bot-def-store.js readVerifiedBotDef), which
 *      must carry the owner's opt-in `core_doors: true`. A definition that does not verify — changed
 *      outside Crow, its MAC gone, an unknown bot — is refused 403, as is one that never opted in:
 *      the opt-in is MAC'd, so only the owner can set it, and the door serves exactly the canary bots.
 *
 * An unsigned or unverified caller is refused on EVERY path of the mount, tools/list included. The
 * claims the guard pinned (`{botId, threadId, gatewayType, projectId, tokenScope}`) reach the mount
 * as `req.auth.extra`, and the caller context this module builds for the mount (`coreBotDoorCaller`)
 * is what the server factory reads: the bot is the server's BASE actor
 * (`{kind: "bot", id, botSession: true}`, frozen), so no per-call `_meta` or header can widen it, and
 * `botSession` keeps the reserved voice-bot id an ordinary bound bot. The bot's home project comes
 * from the verified definition through the share gate's own verified read.
 *
 * A SESSION BELONGS TO ITS BOT. A session is opened by one verified (bot, thread, gateway) and the
 * mount records that tuple as the session's owner; a later request on the same session id that is
 * verified for a different tuple is refused 401, so one bot cannot ride another bot's session even
 * if it learned the id.
 *
 * A BOT'S SYNC MUST PASS THE SYNC DOOR (I1). These doors run the memory server INSIDE the gateway,
 * where a live instance-sync manager exists, so its emits used to reach `emitOrQueue` with the
 * owner's authority: a core-door bot updating one of the owner's context sections was signed and
 * delivered to every peer, which is exactly what the reserved `bot.` prefix and the sync door's
 * policy exist to stop. `createMemoryBotServer` therefore hands the server `botSyncEmitAdapter`
 * (`applySyncDoorChange` from `routes/sync-bot-door.js`: the SAME per-change decision
 * `POST /sync-bot/enqueue` applies) instead of the raw manager, so a bot's change is judged with the
 * bot's verified identity and a refused one stays local.
 *
 * A CONTAINED BOT GETS NO NEW EGRESS. A relayed socket (servers/shared/bot-doors.js isRelayedSocket)
 * is a contained bot, which has no network of its own; the project tools that fetch a page or run a
 * web search would otherwise fetch FOR it from the gateway. On a relayed session those two seams are
 * replaced by refusals, so a contained bot reaches no more of the network through the door than it
 * did through its stdio child. A host-tier bot (not relayed) keeps them, as it has today. With
 * `CROW_BOT_DOOR_FETCH` on (servers/shared/door-fetch-flag.js, off by default) a relayed session's
 * page fetch is real instead, under the bot's own egress relay rules on every hop
 * (servers/gateway/door-page-fetch.js: https on the relay's port, the bot's egress list, every
 * address passing both fetch-page's and the relay's classifier) and per-bot rate and in-flight caps, so the
 * gateway fetches nothing for the bot that its relay would refuse. Web search stays refused: it
 * carries the owner's search API key.
 *
 * HOST-ONLY: imported by the gateway's boot alone. Nothing bot-reachable imports this module.
 */
import { createDbClient } from "../db.js";
import { createMemoryServer } from "../memory/server.js";
import { createProjectServer } from "../research/server.js";
import { createStorageServer } from "../storage/server.js";
import { createScopedStorageBackend } from "../storage/s3-client.js";
import { askerRank, RANK_CLOUD } from "../memory/summary-recall.js";
import { readVerifiedBotDef } from "../shared/bot-def-store.js";
import { isRelayedSocket } from "../shared/bot-doors.js";
import { BOT_STORAGE_KEY_MISSING, readBotStorageKey } from "../shared/bot-storage-key.js";
import { resolveCrowHome } from "../shared/crow-home.js";
import { CORE_DOORS_DEF_KEY, defOptsIntoCoreDoors } from "../shared/core-doors-flag.js";
import { doorFetchFlagOn } from "../shared/door-fetch-flag.js";
import { createRelayedDoorFetch, refusedFetch } from "./door-page-fetch.js";
import { currentCaller } from "./caller-context.js";
import { applySyncDoorChange } from "./routes/sync-bot-door.js";
import { syncDoorPolicyFor } from "../shared/sync-door-policy.js";
import { MEMORY_BOT_TOKEN, PROJECTS_BOT_TOKEN, STORAGE_BOT_TOKEN, localOperatorAuth } from "./local-token.js";
import { verifyMemoryActorSig, verifyProjectsActorSig, verifyStorageActorSig } from "../../scripts/pi-bots/actor-sig.mjs";

/** The mount prefixes and the one path each bot config names. */
export const MEMORY_BOT_MCP_PREFIX = "/memory-bot";
export const MEMORY_BOT_DOOR_PATH = "/memory-bot/mcp";
export const PROJECTS_BOT_MCP_PREFIX = "/projects-bot";
export const PROJECTS_BOT_DOOR_PATH = "/projects-bot/mcp";
export const STORAGE_BOT_MCP_PREFIX = "/storage-bot";
export const STORAGE_BOT_DOOR_PATH = "/storage-bot/mcp";

/** The actor-signature kinds; each its own MAC domain in actor-sig.mjs. */
export const MEMORY_BOT_ACTOR_KIND = "memory";
export const PROJECTS_BOT_ACTOR_KIND = "projects";
export const STORAGE_BOT_ACTOR_KIND = "storage";

/** The token scopes a request carries once a guard admitted it (local-token.js's path scopes). */
export const MEMORY_BOT_TOKEN_SCOPE = "memory-bot";
export const PROJECTS_BOT_TOKEN_SCOPE = "projects-bot";
export const STORAGE_BOT_TOKEN_SCOPE = "storage-bot";

/**
 * The per-bot opt-in is a field of the bot DEFINITION (servers/shared/core-doors-flag.js). The
 * definition is MAC'd (bot-def-mac.js), so only the owner's own writes can set it; a contained bot
 * that writes it into its row makes the row fail verification, and the door then refuses it outright.
 */
export { CORE_DOORS_DEF_KEY, defOptsIntoCoreDoors };

const DOORS = Object.freeze({
  memory: Object.freeze({
    prefix: MEMORY_BOT_MCP_PREFIX, kind: MEMORY_BOT_ACTOR_KIND, scope: MEMORY_BOT_TOKEN_SCOPE,
    token: MEMORY_BOT_TOKEN, verify: verifyMemoryActorSig,
  }),
  projects: Object.freeze({
    prefix: PROJECTS_BOT_MCP_PREFIX, kind: PROJECTS_BOT_ACTOR_KIND, scope: PROJECTS_BOT_TOKEN_SCOPE,
    token: PROJECTS_BOT_TOKEN, verify: verifyProjectsActorSig,
  }),
  storage: Object.freeze({
    prefix: STORAGE_BOT_MCP_PREFIX, kind: STORAGE_BOT_ACTOR_KIND, scope: STORAGE_BOT_TOKEN_SCOPE,
    token: STORAGE_BOT_TOKEN, verify: verifyStorageActorSig,
  }),
});

function doorOf(name) {
  const door = DOORS[name];
  if (!door) throw new TypeError(`core bot door must be "memory", "projects" or "storage", got ${String(name)}`);
  return door;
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
 * The owner tag a door session is recorded under (routes/mcp.js stores `req.auth.clientId` as the
 * session's owner). The whole verified tuple, plus whether the socket was relayed, so a session is
 * reusable only by the same bot, thread and gateway, through the same kind of socket.
 */
export function doorSessionOwner(scope, { botId, threadId, gatewayType, relayed }) {
  return `bot-door:${JSON.stringify([scope, botId, threadId ?? null, gatewayType ?? null, relayed === true])}`;
}

/** The session id a request continues, if any (streamable header, or the SSE messages query). */
function sessionIdOf(req) {
  const header = headerValue(req?.headers, "mcp-session-id");
  if (header) return header;
  const q = req?.query && typeof req.query.sessionId === "string" ? req.query.sessionId : null;
  return q || null;
}

/** A definition's `permission_policy.egress` list (exact or `*.suffix` names), or null for none. */
function egressListOf(def) {
  const list = def && def.permission_policy && def.permission_policy.egress;
  return Array.isArray(list) ? list.filter((x) => typeof x === "string") : null;
}

/**
 * The auth wrapper `boot/mcp-mounts.js` installs in front of `mountMcpServer(app, "/memory-bot", …)`
 * (door "memory"), `mountMcpServer(app, "/projects-bot", …)` (door "projects") or
 * `mountMcpServer(app, "/storage-bot", …)` (door "storage").
 *
 * A request is admitted when ALL hold: its bearer is a live token of the door's own family; the
 * actor headers carry the door's kind, a bot id and a signature over (bot, thread, gateway) that
 * verifies; the bot's definition verifies and opted in (`core_doors: true`); and, for a request on an
 * existing session, that session was opened by this same verified tuple. A token or signature
 * failure is 401; a verified bot whose definition does not verify or never opted in is 403.
 *
 * @param {"memory"|"projects"|"storage"} doorName
 * @param {{createDb?: Function, validateToken?: (req: object, token: string) => Promise<boolean>,
 *   verifyActor?: Function, readDef?: (db: object, botId: string) => Promise<object>,
 *   sessionStores?: () => Array<Map<string, {owner?: string}>>}} [deps]
 * @returns {(req: object, res: object, next: Function) => unknown}
 */
export function coreBotDoorMountAuth(doorName, deps = {}) {
  const door = doorOf(doorName);
  const createDb = typeof deps.createDb === "function" ? deps.createDb : createDbClient;
  const verifyActor = typeof deps.verifyActor === "function" ? deps.verifyActor : door.verify;
  const readDef = typeof deps.readDef === "function" ? deps.readDef : readVerifiedBotDef;

  return async (req, res, next) => {
    const token = bearerOf(req);
    if (!token) return unauthorized(res);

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
        else valid = (await door.token.validate(openDb(), token)) === true;
      } catch {
        valid = false;
      }
      if (!valid) return unauthorized(res);

      let signed = false;
      try {
        signed = kind === door.kind && Boolean(botId) && Boolean(sig)
          && verifyActor({ botId, threadId, gatewayType, sig }) === true;
      } catch {
        signed = false;
      }
      if (!signed) return unauthorized(res);

      // The identity and scope come from the VERIFIED definition, never from the request.
      let read = null;
      try {
        read = await readDef(openDb(), botId);
      } catch {
        read = null;
      }
      if (!read || read.ok !== true) {
        if (read && read.reason && read.reason !== "unknown-bot") {
          console.warn(`[bot-def] ${botId} settings could not be verified (${read.reason}); the ${door.kind} door refused it`);
        }
        return forbidden(res);
      }
      if (!defOptsIntoCoreDoors(read.def)) return forbidden(res);
      if (Number(read.row?.enabled) !== 1) return forbidden(res);

      const relayed = isRelayedSocket(req.socket);
      const claims = {
        botId,
        threadId: threadId || null,
        gatewayType: gatewayType || null,
        projectId: read.row?.project_id == null ? null : Number(read.row.project_id),
        relayed,
        // The bot's own egress list, from the VERIFIED definition, as admitted: its relay narrows
        // CONNECT to it. A relayed door fetch re-reads it per call (verifiedEgressReader below).
        egressAllow: egressListOf(read.def),
      };
      const owner = doorSessionOwner(door.scope, claims);

      // One session id source per request: a header AND a query id could name two different sessions.
      if (headerValue(headers, "mcp-session-id") && typeof req.query?.sessionId === "string") return unauthorized(res);

      // A session belongs to the tuple that opened it.
      const sid = sessionIdOf(req);
      if (sid && typeof deps.sessionStores === "function") {
        for (const store of deps.sessionStores() || []) {
          const session = store && typeof store.get === "function" ? store.get(sid) : undefined;
          if (session && session.owner !== owner) return unauthorized(res);
        }
      }

      req.localTokenAuth = { token: "local-mcp", scope: door.scope };
      req.auth = { ...localOperatorAuth(door.scope, claims), clientId: owner };
      return next();
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}

/* ---------------------------------------------------------------- caller context */

/** The claims a door guard pinned on this request, for this door's scope only; else null. */
function claimsFor(req, scope) {
  const extra = req?.auth?.extra;
  if (!extra || extra.tokenScope !== scope) return null;
  const botId = typeof extra.botId === "string" ? extra.botId.trim() : "";
  if (!botId) return null;
  return extra;
}

/**
 * The caller context a door mount runs its handlers in (mountMcpServer's `callerFor` option): the
 * verified bot, never the owner. A request the door's guard did not admit has no caller at all, and
 * the server factory then refuses to build.
 */
export function coreBotDoorCaller(doorName) {
  const door = doorOf(doorName);
  return (req) => {
    const c = claimsFor(req, door.scope);
    if (!c) return { caller: null, peer: false, crossHost: false, botId: null, doorScope: null };
    return {
      caller: `bot:${c.botId}`,
      botId: c.botId,
      threadId: c.threadId ?? null,
      gatewayType: c.gatewayType ?? null,
      projectId: c.projectId ?? null,
      relayed: c.relayed === true,
      egressAllow: Array.isArray(c.egressAllow) ? c.egressAllow : null,
      peer: false,
      crossHost: false,
      doorScope: door.scope,
    };
  };
}

/** The verified bot this server is being built for, from the caller context; throws without one. */
function doorBot(scope, caller = currentCaller()) {
  if (!caller || caller.doorScope !== scope || typeof caller.botId !== "string" || !caller.botId) {
    throw new Error("a core bot door server is built only for a request its guard admitted");
  }
  return {
    actor: Object.freeze({ kind: "bot", id: caller.botId, botSession: true }),
    threadId: caller.threadId ?? null,
    relayed: caller.relayed === true,
    egressAllow: Array.isArray(caller.egressAllow) ? caller.egressAllow : null,
  };
}

/* --------------------------------------------------------------------- the servers */

/** A webSearch seam that refuses: the shape brave-search.js answers a failed search with. */
async function refusedSearch() {
  return { ok: false, reason: "Web search is not available to a contained bot." };
}

/**
 * The summary-recall rank for a door bot: only a bot whose definition verifies is ranked by where its
 * model runs (summary-recall.js askerRank); anything else ranks as the cloud (fail closed), so an
 * unverified row never raises what session summaries a bot may recall.
 */
function verifiedAskerRank({ createDb, threadId, readDef }) {
  return async (actor) => {
    let db = null;
    try {
      db = createDb();
      const read = await readDef(db, actor.id);
      if (!read || read.ok !== true) return RANK_CLOUD;
      return await askerRank(db, actor, { threadId });
    } catch {
      return RANK_CLOUD;
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}

/**
 * THE BOT'S SYNC EMIT ADAPTER (I1). A core-door bot's memory tools run in the GATEWAY
 * (`createMemoryServer` here, with the gateway's LIVE sync manager), so without this the server's
 * emits would reach `emitOrQueue` as the owner: a bot's `crow_update_context_section` on one of the
 * owner's sections would be signed and delivered to every peer. With it, every emit a bot's memory
 * server makes is judged by `applySyncDoorChange` — the very decision `POST /sync-bot/enqueue`
 * applies — with the bot's verified identity, and a refused change simply stays local (the local
 * write already happened; that is the door's contract for a sandboxed child too).
 *
 * It re-reads the VERIFIED definition on every emit (never a cached one), exactly as the HTTP door
 * does per request. The key comes from the row the server is emitting, because the door re-reads the
 * live row by key anyway and never trusts a payload.
 *
 * `feedsDisabled: false` is what makes `emitOrQueue` treat this as a live manager; `emitChange`
 * answers a truthy ack when the door accepted, and `null` ("not emitted", which is what the emit
 * sites already tolerate) otherwise.
 *
 * @param {{botId: string, createDb?: Function, readDef?: Function, getSyncManager?: () => object|null}} o
 * @returns {{feedsDisabled: false, emitChange: Function}}
 */
export function botSyncEmitAdapter({ botId, createDb = createDbClient, readDef, getSyncManager } = {}) {
  const effectiveReadDef = typeof readDef === "function" ? readDef : readVerifiedBotDef;
  return {
    feedsDisabled: false,
    async emitChange(table, op, row) {
      const rule = syncDoorPolicyFor(table, op);
      if (!rule.ok) return null;
      const key = {};
      for (const column of rule.keys) {
        const value = row?.[column];
        if (value === undefined || value === null) return null;
        key[column] = value;
      }
      let db = null;
      try {
        db = createDb();
        const outcome = await applySyncDoorChange({ db, botId, table, op, key, readDef: effectiveReadDef, getSyncManager });
        if (!outcome.ok) return null;
        return { queued: outcome.queued === true };
      } catch {
        return null;
      } finally {
        if (db) { try { db.close(); } catch { /* already closed */ } }
      }
    },
  };
}

/**
 * Build the memory server for the bot the door's guard verified (read from the caller context).
 *
 * `verifyActor` is the door's own credential, checked by the MOUNT GUARD (coreBotDoorMountAuth) and
 * never here; boot names it on this factory so the mount reads as a SIGNED bot door in
 * boot/mcp-mounts.js (tests/mcp-writer-owner-mounts.test.js classifies every mount by that name).
 *
 * The server is handed the SYNC EMIT ADAPTER, never the raw manager (I1): a bot actor's change must
 * pass the same rules as the HTTP door before it can reach `emitOrQueue`.
 *
 * @param {{instructions?: string, syncManager?: object, verifyActor?: Function, createDb?: Function,
 *   readDef?: Function, createServer?: Function, caller?: object, env?: object}} [options]
 */
export function createMemoryBotServer(options = {}) {
  if (options.verifyActor !== undefined && typeof options.verifyActor !== "function") {
    throw new TypeError("createMemoryBotServer: verifyActor must be the door's actor verifier (the mount guard runs it)");
  }
  const { actor, threadId } = doorBot(MEMORY_BOT_TOKEN_SCOPE, options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createMemoryServer;
  const createDb = typeof options.createDb === "function" ? options.createDb : createDbClient;
  const readDef = typeof options.readDef === "function" ? options.readDef : readVerifiedBotDef;
  const liveManager = options.syncManager || null;
  return build(options.dbPath, {
    ...(options.instructions ? { instructions: options.instructions } : {}),
    syncManager: botSyncEmitAdapter({
      botId: actor.id,
      createDb: () => createDb(options.dbPath),
      readDef,
      getSyncManager: () => liveManager,
    }),
    actor,
    actorThread: threadId,
    summaryAskerRank: verifiedAskerRank({ createDb, readDef, threadId }),
  });
}

/** The test-seam keys createProjectsBotServer passes on to createRelayedDoorFetch. */
const DOOR_FETCH_SEAM_KEYS = ["limiter", "localTable", "lookup", "request", "egress", "fetchPage"];

function doorFetchSeams(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of DOOR_FETCH_SEAM_KEYS) if (raw[key] !== undefined) out[key] = raw[key];
  return out;
}

/**
 * The bot's egress list, re-read from its VERIFIED definition for one door fetch: the same three
 * checks the mount guard made (verifies, opted into the core doors, enabled), else no fetch.
 */
function verifiedEgressReader({ botId, createDb, readDef }) {
  return async () => {
    let db = null;
    try {
      db = createDb();
      const read = await readDef(db, botId);
      if (!read || read.ok !== true || !defOptsIntoCoreDoors(read.def) || Number(read.row?.enabled) !== 1) return { ok: false };
      return { ok: true, list: egressListOf(read.def) };
    } catch {
      return { ok: false };
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }
  };
}

/**
 * Build the projects server for the bot the door's guard verified (read from the caller context).
 * A relayed (contained) session gets a refusing web-search seam and, unless CROW_BOT_DOOR_FETCH is
 * on, a refusing page-fetch seam; see the header.
 *
 * @param {{instructions?: string, verifyActor?: Function, createServer?: Function, caller?: object,
 *   fetchPage?: Function, webSearch?: Function, env?: object, createDb?: Function, readDef?: Function,
 *   doorFetch?: object}} [options]
 *   `doorFetch` is createRelayedDoorFetch's test seam: only its `limiter`, `localTable`, `lookup`,
 *   `request`, `egress` and `fetchPage` keys are read, never `botId` or the egress list, which come
 *   from the verified bot (the list re-read from its verified definition on every fetch). The
 *   production mount (boot/mcp-mounts.js) passes none of these, and nothing in a request reaches them.
 */
export function createProjectsBotServer(options = {}) {
  if (options.verifyActor !== undefined && typeof options.verifyActor !== "function") {
    throw new TypeError("createProjectsBotServer: verifyActor must be the door's actor verifier (the mount guard runs it)");
  }
  const { actor, relayed } = doorBot(PROJECTS_BOT_TOKEN_SCOPE, options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createProjectServer;
  const seams = relayed
    ? {
      fetchPage: doorFetchFlagOn(options.env || process.env)
        ? createRelayedDoorFetch({
          ...doorFetchSeams(options.doorFetch),
          botId: actor.id,
          readEgress: verifiedEgressReader({
            botId: actor.id,
            createDb: typeof options.createDb === "function" ? options.createDb : () => createDbClient(options.dbPath),
            readDef: typeof options.readDef === "function" ? options.readDef : readVerifiedBotDef,
          }),
          env: options.env || process.env,
        })
        : refusedFetch,
      webSearch: refusedSearch,
    }
    : {
      ...(typeof options.fetchPage === "function" ? { fetchPage: options.fetchPage } : {}),
      ...(typeof options.webSearch === "function" ? { webSearch: options.webSearch } : {}),
    };
  return build(options.dbPath, {
    ...(options.instructions ? { instructions: options.instructions } : {}),
    actor,
    ...seams,
  });
}

/* ------------------------------------------------------------------ the storage door */

/**
 * The backend a door-served storage server uses when the bot has NO usable key: nothing is
 * configured, so every storage tool answers createStorageServer's own "Storage is not configured"
 * result — the same outcome the stdio child reaches through `useNoStorage` + a null client. The
 * server still registers its tools (as the child does); only the calls say storage is off.
 */
function storageOffBackend() {
  const refuse = async () => { throw new Error("Storage not configured"); };
  return {
    isAvailable: async () => false,
    uploadObject: refuse,
    getPresignedUrl: refuse,
    getPresignedUploadUrl: refuse,
    deleteObject: refuse,
    getBucketStats: refuse,
    defaultBucket: () => "crow-files",
  };
}

/**
 * The instance's BOT-SCOPED storage backend, read HOST-SIDE from
 * `<CROW_HOME>/secrets/bot-storage.json` (servers/shared/bot-storage-key.js) — the credential
 * scripts/ops/minio-bot-storage.sh provisions for bots, path-scoped to `projects/*`, `bots/*`,
 * `studio/*` and `sunvox-studio/*`. It is NEVER this instance's `storage.shared.*` settings and
 * never the identity: the door holds no seed, and the gateway's own S3 client is left untouched.
 * ONE key serves every bot on the host (see the header), so it isolates nothing by itself: what a
 * bot reaches is decided by the server, which is built for that verified bot alone.
 *
 * No key file is a NORMAL state (storage off, no line: the bot's writer already says so once per
 * spawn). A key file that exists and cannot be used is a FAULT, and gets one line naming the reason
 * (never a value), exactly as the bot engine reports the two differently.
 *
 * @param {string} botId the verified bot (for the one log line only)
 * @param {{readKey?: Function, createClient?: Function, crowHome?: string}} [deps] test seams
 */
function botStorageBackend(botId, { readKey = readBotStorageKey, createClient, crowHome } = {}) {
  let read;
  try {
    read = readKey({ crowHome: crowHome || resolveCrowHome() });
  } catch {
    read = { config: null, reason: "the bot storage key file could not be read" };
  }
  if (!read || !read.config) {
    const reason = (read && read.reason) || "no bot storage key";
    if (reason !== BOT_STORAGE_KEY_MISSING) {
      console.warn(`[storage-bot] ${botId}: shared storage is off (${reason})`);
    }
    return storageOffBackend();
  }
  return createScopedStorageBackend(read.config, { createClient });
}

/**
 * Build the storage server for the bot the door's guard verified (read from the caller context).
 *
 * The bot is the server's frozen BASE actor (`{kind: "bot", id, botSession: true}`, frozen), exactly
 * as for the other two doors, so no per-call `_meta` or header widens it and the share gate
 * (servers/shared/project-share-scope.js) decides every call with the verified identity: a project
 * upload into the bot's home project (or a write share), a project-less upload under
 * `bots/<bot id>/`, a `storage_files` row written by the gateway with the bot as the uploader. The
 * caps a bot gets (1 MB base64, the bucket quota, the 300 s URL cap, no bucket override, no
 * blog_post attachment) are createStorageServer's own, unchanged: this is the same server the stdio
 * child runs, minus the three SDXL background tools (`backgroundTools: false`): those make the
 * process that runs the server call the image service on the host's loopback and set the
 * instance-wide background, which is exactly the reach a contained bot does not have. There is no
 * per-bot CALL cap yet (the same backlog the memory and projects doors have): the only limits are
 * the storage server's own, above.
 *
 * `verifyActor` is the door's own credential, checked by the MOUNT GUARD and never here; boot names
 * it on this factory so the mount reads as a SIGNED bot door in boot/mcp-mounts.js
 * (tests/mcp-writer-owner-mounts.test.js classifies every mount by that name).
 *
 * @param {{instructions?: string, verifyActor?: Function, createServer?: Function, caller?: object,
 *   dbPath?: string, storageKey?: {config: object|null, reason: string}, createClient?: Function,
 *   crowHome?: string}} [options]
 *   `storageKey`/`createClient`/`crowHome` are test seams for the bot-scoped key and its backend; the
 *   production mount (boot/mcp-mounts.js) passes none of them.
 */
export function createStorageBotServer(options = {}) {
  if (options.verifyActor !== undefined && typeof options.verifyActor !== "function") {
    throw new TypeError("createStorageBotServer: verifyActor must be the door's actor verifier (the mount guard runs it)");
  }
  const { actor } = doorBot(STORAGE_BOT_TOKEN_SCOPE, options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createStorageServer;
  const backend = botStorageBackend(actor.id, {
    ...(options.storageKey ? { readKey: () => options.storageKey } : {}),
    createClient: options.createClient,
    crowHome: options.crowHome,
  });
  return build(options.dbPath, {
    ...(options.instructions ? { instructions: options.instructions } : {}),
    baseActor: actor,
    s3: backend,
    // The SDXL background tools would make this gateway call the image service on its own loopback
    // and set the instance-wide background for a bot; the door serves the file tools only.
    backgroundTools: false,
  });
}
