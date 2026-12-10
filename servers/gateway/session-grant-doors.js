/**
 * THE GRANT DOORS (#95 PR 1 + PR 2, design §5 "Per door"): the tools served BY THE GATEWAY to a
 * connected session, at `/session/memory/mcp`, `/session/projects/mcp`, `/session/artifacts/mcp`
 * (PR 1) and `/session/board/mcp` (PR 2). The per-grant ROUTER lives beside this file
 * (`servers/gateway/session-grant-router.js`) and reuses the mount guard and caller context here.
 *
 * ADMISSION IS NOT HERE. `servers/gateway/session-grant-auth.js` owns every `/session/*` path: a
 * `csg_` grant is the ONLY credential it accepts, it refuses a relayed socket, a proxied loopback and
 * a Funnel-marked request, and it checks the audience, the grant record, the door in the grant's
 * `doors` and the project triple. This module never authenticates anything: it reads the grant the
 * admission chain already verified off the request and builds the server for it. A mount below is
 * wired with `authMiddleware: null` on purpose, so the OAuth fallback and `applyLocalTokenAuth` are
 * not even reachable from a `/session` path — the chain either admitted the request (and set
 * `req.auth` + `req.sessionGrant`) or it answered 401 and never called `next()`.
 *
 * THE ACTOR IS THE GRANT'S, FROZEN. `req.sessionGrant.actor` is
 * `{kind:"grant", id, projectId, label}` (servers/research/actor.js `grantActor`), built from the
 * verified record — never from a header, `_meta` or the request body. The server factories below use
 * it as their construction-time BASE actor exactly as `core-bot-doors.js` uses a verified bot, so
 * `resolveCallActor` returns it first (design R2) and no per-call input can widen or narrow it. A
 * request the chain did not admit has no grant on it, and the factory then REFUSES to build.
 *
 * SCOPING IS THE BOT'S, WITH THE GRANT'S PROJECT AS HOME. `createMemoryServer` /
 * `createProjectServer` run their own share gate (`servers/shared/project-share-scope.js`), which
 * already binds a `grant` actor: home = the grant's project (re-read from `project_spaces` on every
 * call, never `pi_bot_defs`), no shares, owner-only tools refused, an omitted `project_id` means
 * home, and another project's id is refused `no_share`.
 *
 * WEB SEARCH AND PAGE FETCH ARE REFUSED (design §5, lane B item 1). Claude Code has its own search;
 * Crow's would spend the owner's search API key, and a gateway fetch would add request-forgery risk
 * from the gateway's network position. Both seams are replaced with refusals for the grant mount, the
 * way a relayed bot's projects door replaces them (core-bot-doors.js), so NO tool that reaches the
 * seam can search or fetch for a session — `crow_web_search`, `crow_fetch_source`, a
 * `crow_add_source` that names a url and `crow_verify_source`'s stale-copy refetch included.
 *
 * THE ARTIFACTS DOOR hands the bundle's own MCP server (`bundles/artifacts/server/mcp.js`, the same
 * one `/artifacts` mounts for the owner) an `actorFor` that answers the GRANT actor, and the bundle
 * scopes every call through `shell_items.project_id` (design §5: create files the artifact into the
 * grant's project in the same transaction and rolls back unless the row it re-reads is that project;
 * get/list/edit/comment only see an artifact filed in the grant's project; a grant never refiles
 * anything). The owner's `/artifacts` mount is unchanged and still resolves its actor its own way.
 *
 * WHY THE MOUNTS LIVE IN THIS FILE, NOT boot/mcp-mounts.js. `tests/mcp-writer-owner-mounts.test.js`
 * derives every `mountMcpServer` prefix in the two boot files and requires an UNSIGNED one to be an
 * owner mount that a bot config must never carry. A `/session` prefix is neither signed nor an owner
 * mount: its credential is a grant, which no bot and no operator client ever holds, and
 * `applyLocalTokenAuth` is not on the path at all. The boot files therefore call the two mount
 * helpers here, and the audit keeps classifying the mounts it was written for.
 *
 * HOST-ONLY: imported by the gateway's boot alone. Nothing bot-reachable imports this module.
 */
import { createMemoryServer } from "../memory/server.js";
import { createProjectServer } from "../research/server.js";
import { createBoardMcpServer } from "./board-mcp.js";
import { isGrant } from "../research/actor.js";
import { currentCaller } from "./caller-context.js";
import { mountMcpServer } from "./routes/mcp.js";
import { refuseSessionGrant } from "./session-grant-auth.js";

/** The door mounts this module serves, and the per-grant router's own module (PR 2). */
export const SESSION_MEMORY_MCP_PREFIX = "/session/memory";
export const SESSION_MEMORY_DOOR_PATH = "/session/memory/mcp";
export const SESSION_PROJECTS_MCP_PREFIX = "/session/projects";
export const SESSION_PROJECTS_DOOR_PATH = "/session/projects/mcp";
export const SESSION_ARTIFACTS_MCP_PREFIX = "/session/artifacts";
export const SESSION_ARTIFACTS_DOOR_PATH = "/session/artifacts/mcp";
export const SESSION_BOARD_MCP_PREFIX = "/session/board";
export const SESSION_BOARD_DOOR_PATH = "/session/board/mcp";

/** The caller-context scope every grant door stamps (the admission chain's own token scope). */
export const SESSION_GRANT_DOOR_SCOPE = "session-grant";

/** The fixed refusal a grant's web search gets (its shape is brave-search's failed result). */
export const GRANT_NO_WEB_SEARCH = "Web search is not available to a connected session: use your own search.";

/** The fixed refusal a grant's page fetch gets (the shape fetch-page.js answers a failed fetch with). */
export const GRANT_NO_PAGE_FETCH = "Crow does not fetch web pages for a connected session: open the page yourself and send what you need.";

/** A caller context for a request the admission chain did not admit: no grant, no server. */
const NO_CALLER = Object.freeze({ caller: null, peer: false, crossHost: false, botId: null, doorScope: null });

/**
 * The door's OWN guard, installed in front of each mount: the request must carry the grant and door
 * the admission chain verified, or it gets the chain's ONE fixed 401. The chain already owns every
 * `/session/*` request, so this can only ever fire on a request that reached a mount without it — a
 * future re-ordering, a second app, a mount registered on its own. It is the belt to the chain's
 * braces: a `/session` mount is never reachable with any credential but a verified grant.
 *
 * @param {"memory"|"projects"|"artifacts"|"board"|"router"} doorName
 * @returns {(req: object, res: object, next: Function) => unknown}
 */
export function sessionGrantDoorMountAuth(doorName) {
  return (req, res, next) => {
    const admitted = req?.sessionGrant;
    if (admitted && admitted.door === doorName && isGrant(admitted.actor)) return next();
    return refuseSessionGrant(res);
  };
}

/**
 * The `callerFor` a `/session` mount runs its handlers in: the grant the admission chain verified on
 * THIS request, for THIS door. Anything else — a request admitted for another door, or one that never
 * passed the chain — is a null caller, and the server factory then refuses to build.
 *
 * @param {"memory"|"projects"|"artifacts"|"board"|"router"} doorName
 * @returns {(req: object) => object}
 */
export function sessionGrantDoorCaller(doorName) {
  return (req) => {
    const admitted = req?.sessionGrant;
    if (!admitted || admitted.door !== doorName) return NO_CALLER;
    if (!isGrant(admitted.actor)) return NO_CALLER;
    const projectId = Number(admitted.grant?.project?.id ?? admitted.actor.projectId);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) return NO_CALLER;
    return {
      caller: `grant:${admitted.id}`,
      grantId: admitted.id,
      projectId,
      label: admitted.actor.label ?? null,
      door: doorName,
      actor: admitted.actor,
      // The grant's `servers` list, which the per-grant router filters to (never widened here).
      servers: Array.isArray(admitted.grant?.servers) ? admitted.grant.servers.map((s) => ({ id: String(s?.id ?? ""), installed_at: String(s?.installed_at ?? "") })) : [],
      peer: false,
      crossHost: false,
      botId: null,
      doorScope: SESSION_GRANT_DOOR_SCOPE,
    };
  };
}

/**
 * The frozen grant actor this server is being built for, from the caller context. Throws when the
 * context is not this door's (a mount without an admitted grant never builds a server).
 */
function doorGrant(doorName, caller = currentCaller()) {
  if (!caller || caller.doorScope !== SESSION_GRANT_DOOR_SCOPE || caller.door !== doorName) {
    throw new Error("a session grant door server is built only for a request its admission chain admitted");
  }
  if (!isGrant(caller.actor)) throw new Error("a session grant door server is built only for a verified grant");
  return caller.actor;
}

/**
 * The `actorFor` the artifacts bundle is handed on the `/session/artifacts` mount: the grant actor,
 * or the bundle's own `UNATTRIBUTED` marker (a caller with no grant sees nothing). The bundle never
 * reads a header here, so nothing a request carries can name another actor.
 *
 * @param {object} unattributed the bundle's UNATTRIBUTED constant
 * @returns {(extra: object) => object}
 */
export function sessionGrantArtifactsActorFor(unattributed) {
  const refused = unattributed || Object.freeze({ kind: "unattributed", id: null, thread: null, gateway: null });
  return () => {
    const caller = currentCaller();
    if (!caller || caller.doorScope !== SESSION_GRANT_DOOR_SCOPE || caller.door !== "artifacts") return refused;
    return isGrant(caller.actor) ? caller.actor : refused;
  };
}

/* ------------------------------------------------------------------ web seams */

/** A webSearch seam that refuses: the shape brave-search.js answers a failed search with. */
async function refusedWebSearch() {
  return { ok: false, reason: GRANT_NO_WEB_SEARCH };
}

/** A fetchPage seam that refuses: the shape fetch-page.js answers a failed fetch with. */
async function refusedPageFetch(url) {
  return {
    ok: false,
    fetch_status: "failed",
    reason: GRANT_NO_PAGE_FETCH,
    final_url: typeof url === "string" ? url : null,
    http_status: null,
  };
}

/* --------------------------------------------------------------------- servers */

/**
 * The memory server for the grant the admission chain verified. The live sync manager is passed on
 * exactly as the owner's own `/memory` mount gets it: a connected session runs on this host as the
 * owner (design §9.7 — the grant scopes Crow's TOOLS, never the session's own reach), so its memory
 * rows are ordinary project data and reach paired peers like any other write in that project.
 *
 * @param {{dbPath?: string, instructions?: string, syncManager?: object, createServer?: Function,
 *   caller?: object}} [options]
 */
export function createSessionMemoryServer(options = {}) {
  const actor = doorGrant("memory", options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createMemoryServer;
  return build(options.dbPath, {
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.syncManager ? { syncManager: options.syncManager } : {}),
    actor,
    actorThread: null,
  });
}

/**
 * The projects server for the grant the admission chain verified. A grant gets no web search and no
 * page fetch (the header): both seams refuse, so every tool that reaches them — the search, the
 * source fetch, an add with a url, a verify's stale-copy refetch — is refused.
 *
 * @param {{dbPath?: string, instructions?: string, createServer?: Function,
 *   webSearch?: Function, fetchPage?: Function, caller?: object}} [options]
 */
export function createSessionProjectsServer(options = {}) {
  const actor = doorGrant("projects", options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createProjectServer;
  return build(options.dbPath, {
    ...(options.instructions ? { instructions: options.instructions } : {}),
    actor,
    // NEVER replaced by fakes: a grant's search and fetch are refused here, not injectable.
    webSearch: refusedWebSearch,
    fetchPage: refusedPageFetch,
  });
}

/* ---------------------------------------------------------------------- mounts */

/**
 * Mount `/session/memory/mcp` and `/session/projects/mcp`.
 *
 * `authMiddleware: null` is deliberate: the `/session/*` admission chain in `index.js` already owns
 * these paths, and with no `authMiddleware` the mount never runs the peer branch, never reaches the
 * OAuth fallback and never rebuilds an owner auth. The caller context is the only thing a handler
 * reads, and it exists only for an admitted grant.
 *
 * @param {{app: object, sessionManager: object, instructions?: string, syncManager?: object}} o
 */
export function mountSessionGrantDoors({ app, sessionManager, instructions, syncManager } = {}) {
  app.use(SESSION_MEMORY_MCP_PREFIX, sessionGrantDoorMountAuth("memory"));
  mountMcpServer(
    app,
    SESSION_MEMORY_MCP_PREFIX,
    () => createSessionMemoryServer({ instructions, syncManager }),
    sessionManager,
    null,
    null,
    { callerFor: sessionGrantDoorCaller("memory") },
  );
  app.use(SESSION_PROJECTS_MCP_PREFIX, sessionGrantDoorMountAuth("projects"));
  mountMcpServer(
    app,
    SESSION_PROJECTS_MCP_PREFIX,
    () => createSessionProjectsServer({ instructions }),
    sessionManager,
    null,
    null,
    { callerFor: sessionGrantDoorCaller("projects") },
  );
}

/**
 * Mount `/session/artifacts/mcp` with the artifacts bundle's OWN MCP server — the mount the owner's
 * `/artifacts` uses, fed the grant actor instead of an actor resolved from request headers.
 *
 * @param {{app: object, sessionManager: object, createArtifactsMcpServer: Function, db: object,
 *   blobs: object, renderDeps?: object, McpServer: object, z: object, onRoundDone?: Function,
 *   emitExternal?: Function, cardMadeByOwner?: Function, shellMode?: Function}} o
 *   `db`, `blobs`, `renderDeps` and the bundle's hooks are the SAME objects the owner mount was
 *   built with (boot/mcp-mounts.js), so both doors write one store and one blob directory.
 */
export function mountSessionGrantArtifactsDoor(o = {}) {
  const { app, sessionManager, createArtifactsMcpServer } = o;
  if (typeof createArtifactsMcpServer !== "function") throw new TypeError("the artifacts door needs the bundle's MCP factory");
  app.use(SESSION_ARTIFACTS_MCP_PREFIX, sessionGrantDoorMountAuth("artifacts"));
  mountMcpServer(
    app,
    SESSION_ARTIFACTS_MCP_PREFIX,
    () => createArtifactsMcpServer({
      db: o.db,
      blobs: o.blobs,
      McpServer: o.McpServer,
      z: o.z,
      renderDeps: o.renderDeps || {},
      // The grant actor, read from the caller context (never from a header or the request body).
      actorFor: sessionGrantArtifactsActorFor(o.UNATTRIBUTED),
      onRoundDone: o.onRoundDone,
      emitExternal: o.emitExternal,
      cardMadeByOwner: o.cardMadeByOwner,
      shellMode: o.shellMode,
    }),
    sessionManager,
    null,
    null,
    { callerFor: sessionGrantDoorCaller("artifacts") },
  );
}

/**
 * The board server for the grant the admission chain verified (#95 PR 2, design §5 "board").
 *
 * It is the SAME board server the owner's `/board` mount uses, with the grant's `grant` actor in the
 * caller's place: the board's `resolveActor` has an explicit `grant` branch (attribution
 * `grant:<id>`), and a grant is scoped exactly like an agent token — the eleven `AGENT_TOOLS` verbs,
 * `agent_refused` for every owner verb, and a project list that is exactly the grant's project
 * (`agentProjectIds`). Owner-only guards (`assertNotBot`, `assertNotBotOrAgent`) are POSITIVE
 * (`isOwner`), so a grant is refused them like any other non-owner.
 *
 * The bot actor verifiers are passed through exactly as the owner's mount gets them, so nothing about
 * this mount is a weaker board: a grant presents no actor headers (its actor comes from the token
 * scope the chain verified), and a forged header on a grant call is ignored by `resolveActor` before
 * the headers are ever read.
 *
 * @param {{instructions?: string, verifyActor?: Function, verifyThread?: Function, tdb?: object,
 *   cdb?: object, caller?: object, createServer?: Function}} [options]
 */
export function createSessionBoardServer(options = {}) {
  // Proven at construction: this server is built only for a verified grant on THIS door. The per-call
  // actor is the same one, resolved from the token scope the admission chain set on `req.auth`.
  doorGrant("board", options.caller);
  const build = typeof options.createServer === "function" ? options.createServer : createBoardMcpServer;
  return build({
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(typeof options.verifyActor === "function" ? { verifyActor: options.verifyActor } : {}),
    ...(typeof options.verifyThread === "function" ? { verifyThread: options.verifyThread } : {}),
    // Test seams only: the gateway's own mount uses the board's defaults (tasks.db / crow.db).
    ...(options.tdb ? { tdb: options.tdb } : {}),
    ...(options.cdb ? { cdb: options.cdb } : {}),
  });
}

/**
 * Mount `/session/board/mcp`.
 *
 * `authMiddleware: null` is deliberate, exactly as on the memory/projects/artifacts doors: the
 * `/session/*` admission chain already owns the path (a `csg_` grant is its only credential), so
 * this mount never runs the peer branch, never reaches the OAuth fallback and never rebuilds an
 * owner auth. The board resolves the grant from that chain's `req.auth` token scope.
 *
 * @param {{app: object, sessionManager: object, instructions?: string, verifyActor?: Function,
 *   verifyThread?: Function, tdb?: object, cdb?: object}} o
 */
export function mountSessionGrantBoardDoor(o = {}) {
  const { app, sessionManager } = o;
  app.use(SESSION_BOARD_MCP_PREFIX, sessionGrantDoorMountAuth("board"));
  mountMcpServer(
    app,
    SESSION_BOARD_MCP_PREFIX,
    () => createSessionBoardServer({
      instructions: o.instructions,
      verifyActor: o.verifyActor,
      verifyThread: o.verifyThread,
      tdb: o.tdb,
      cdb: o.cdb,
    }),
    sessionManager,
    null,
    null,
    { callerFor: sessionGrantDoorCaller("board") },
  );
}