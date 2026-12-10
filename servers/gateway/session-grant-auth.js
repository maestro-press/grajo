/**
 * THE `/session/*` ADMISSION CHAIN (#95 PR 1, design §5).
 *
 * A connected Claude session authenticates with a GRANT (`csg_` + 43 base64url characters, minted by
 * `servers/shared/session-grants.js`). Every `/session/*` request passes these, in this order, and a
 * refusal anywhere is the SAME 401 with the SAME body — never a 403, never a 404 for a credential
 * problem, and never a `WWW-Authenticate` (a session must not be pushed into an OAuth dance).
 *
 *   1. NOTHING ELSE IS ACCEPTED HERE (R7). On a `/session/*` path this middleware OWNS the request:
 *      it admits a grant or answers 401, and it never calls `next()` for a request it could not
 *      admit. That is what keeps the full local token, the board/agent/path-scoped tokens, a peer's
 *      `instanceAuth` and the OAuth fallback off these paths — they are all tried LATER in
 *      `servers/gateway/index.js` and never see the request.
 *   2. A RELAYED SOCKET IS REFUSED FIRST (before any lookup): a contained bot's egress relay mark is
 *      never a connected session (`isRelayedSocket`).
 *   3. AUDIENCE. A `loopback` grant is accepted only on a DIRECT loopback socket: peer address
 *      127.0.0.1 or ::1 and no `X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `Tailscale-*` header and
 *      no Caddy proxy-socket marker (`servers/shared/peer-class.js`: only `via: "local"` passes).
 *      An `origin:` grant must arrive at exactly the configured origin through its own front; that
 *      front check is finalized with lane B's 95b, so here it requires `CROW_SESSION_ORIGIN` to equal
 *      the grant's origin AND a connection on the dedicated proxy socket — anything else is refused.
 *   4. THE GRANT ITSELF. The store is re-read (cache keyed on mtime + size + generation, see
 *      `readSessionGrantsCached`); the grant is found by its `session:grant` token verifier, its
 *      `record_mac`/enums/expiry/tombstones were checked by that read, and here the door the path
 *      names must be in `doors` and the project triple (id, uuid, slug) must still match an ACTIVE
 *      project.
 *   5. SESSION BINDING. An MCP session id belongs to the grant that opened it. A request naming a
 *      session id another grant opened is refused, exactly like an id no grant ever opened.
 *
 * On success the request carries the grant's FROZEN base actor (`{kind:"grant", id, projectId,
 * label}`, from `servers/research/actor.js` `grantActor`) and the claims a door's `callerFor` reads.
 * It also sets `req.localTokenAuth` with the door's own scope, so `applyLocalTokenAuth`
 * (`servers/gateway/local-token.js`) KEEPS the auth this module built instead of rebuilding an
 * owner's — the door mount admits it without ever going near the OAuth fallback.
 *
 * The doors that serve these paths (`/session/memory`, `/session/projects`, `/session/artifacts`,
 * `/session/board` and `/session/router`) are mounted from boot/mcp-mounts.js and read the grant THIS
 * chain verified on the request (`servers/gateway/session-grant-doors.js` and
 * `servers/gateway/session-grant-router.js`). A `/session` path this chain admits and no mount serves
 * answers 404, exactly like any other unmatched path.
 *
 * `/session/*` is NEVER on Funnel (`PUBLIC_FUNNEL_PREFIXES` has no entry, so `rejectFunneledMiddleware`
 * answers 403 before this middleware ever runs), and this module refuses a Funnel-marked request
 * itself as a belt-and-braces layer, the way every other private surface does.
 */
import { isRelayedSocket } from "../shared/bot-doors.js";
import { classifyPeer } from "../shared/peer-class.js";
import { grantActor, isGrant } from "../research/actor.js";
import {
  findSessionGrantByToken, verifyGrantProject,
} from "../shared/session-grants.js";

/** Every door a `/session` prefix can name, and the path segment that names it. */
export const SESSION_DOORS = Object.freeze(["memory", "projects", "board", "artifacts", "router"]);

/** `/session` or anything below it — never `/sessionfoo`. Case-insensitive: Express routes
 *  case-insensitively by default, so `/SESSION/memory/mcp` reaches the same mount and must pass the
 *  same chain (review LOW). */
const SESSION_PATH_RE = /^\/session(?:\/|$)/i;

/** Does this path belong to the grant surface? */
export function isSessionPath(path) {
  return typeof path === "string" && SESSION_PATH_RE.test(path);
}

/**
 * The door a `/session/...` path names (`/session/memory/mcp` → "memory"), or null for a path that
 * names none. Only the five reviewed segments can be named, so a made-up segment is not a door and
 * the request falls through to the 404.
 */
export function sessionDoorOf(path) {
  if (typeof path !== "string") return null;
  // Case-insensitive for the same reason `isSessionPath` is: the door check must not be skipped by
  // spelling the segment in capitals.
  const m = /^\/session\/([a-z0-9-]+)(?:\/|$)/i.exec(path);
  if (!m) return null;
  const door = m[1].toLowerCase();
  return SESSION_DOORS.includes(door) ? door : null;
}

/**
 * The ONE refusal: 401 and one fixed body, the same shape the core bot doors answer with. No
 * `WWW-Authenticate` on purpose — a session presents a grant, it never starts an OAuth dance.
 */
export function refuseSessionGrant(res) {
  if (!res || res.headersSent) return;
  res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
}

/** The bearer a request presented, or null. */
export function sessionGrantBearer(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token === "" ? null : token;
}

/** The session id a request continues, if any (streamable header, or the SSE messages query). */
function sessionIdOf(req) {
  const raw = req?.headers?.["mcp-session-id"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header != null && String(header).trim() !== "") return String(header).trim();
  const q = req?.query && typeof req.query.sessionId === "string" ? req.query.sessionId.trim() : "";
  return q || null;
}

/**
 * Is this a DIRECT loopback socket — the only place a `loopback` grant is accepted?
 *
 * `classifyPeer` answers `via: "local"` only for a loopback peer that carries no forwarding header
 * (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, …), no `tailscale-*` header, is not a declared
 * `CROW_TRUSTED_PROXIES` address and is not the add-on relay mark. `proxySocket` (the systemd
 * unix socket Caddy dials) and every other class are refused, so Serve, Funnel, Caddy and the
 * relay can never present a loopback grant.
 */
export function directLoopbackPeer(req) {
  let peer;
  try { peer = classifyPeer(req); } catch { return false; }
  if (!peer || peer.proxySocket) return false;
  if (peer.via !== "local") return false;
  return peer.socket === "127.0.0.1" || peer.socket === "::1";
}

/**
 * Does this request arrive at exactly the grant's configured origin, through its own front?
 * FINALIZED WITH LANE B'S 95b; until then it requires the origin to be the one the operator
 * configured (`CROW_SESSION_ORIGIN`, no default) AND a connection the dedicated proxy socket
 * accepted — a `Host` header is forgeable, so it is never consulted.
 */
export function originAudienceSatisfied(req, audience, env = process.env) {
  const origin = String(audience || "").startsWith("origin:") ? String(audience).slice("origin:".length) : null;
  if (!origin) return false;
  const configured = String(env.CROW_SESSION_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!configured || configured !== origin) return false;
  let peer;
  try { peer = classifyPeer(req); } catch { return false; }
  return !!(peer && peer.via === "proxy" && peer.proxySocket);
}

// ─── session binding ───────────────────────────────────────────────────────

/** MCP session id → the grant id that opened it. */
const sessionBindings = new Map();

/** Test seam: forget every session binding this process recorded. */
export function forgetSessionGrantBindings() {
  sessionBindings.clear();
}

/** Test seam: how many session ids this process has bound. */
export function sessionGrantBindingCount() {
  return sessionBindings.size;
}

/** The grant id a session id was bound to, or null. */
export function sessionGrantOfSession(sessionId) {
  return sessionId ? sessionBindings.get(String(sessionId)) || null : null;
}

/**
 * The owner tag an MCP session is recorded under (`routes/mcp.js` stores `req.auth.clientId` as the
 * session's owner and refuses a session whose owner differs). Binding it to the grant id is what
 * makes "this session id belongs to that grant" true for BOTH transports.
 */
export function grantSessionOwner(grantId) {
  return `grant:${String(grantId)}`;
}

/** Bind a session id to a grant (idempotent; a session id never moves between grants). */
function bindSession(sessionId, grantId) {
  const sid = String(sessionId);
  const existing = sessionBindings.get(sid);
  if (existing && existing !== grantId) return false;
  sessionBindings.set(sid, grantId);
  if (sessionBindings.size > 4096) {
    // Bounded: the oldest entries go first (a Map keeps insertion order).
    const first = sessionBindings.keys().next();
    if (!first.done) sessionBindings.delete(first.value);
  }
  return true;
}

// ─── the middleware ────────────────────────────────────────────────────────

const DEFAULT_DEPS = {
  isRelayed: (socket) => isRelayedSocket(socket),
  store: findSessionGrantByToken,
  projectCheck: verifyGrantProject,
  peerIsDirectLoopback: directLoopbackPeer,
  originOk: originAudienceSatisfied,
};

/**
 * The Express middleware `servers/gateway/index.js` installs BEFORE instance auth, on every request.
 *
 * @param {{createDb?: Function, isRelayed?: Function, store?: Function, projectCheck?: Function,
 *   peerIsDirectLoopback?: Function, originOk?: Function, env?: object, doors?: string[]}} [deps]
 *   Every seam is injectable so a test can drive the chain without a database, a store or a socket.
 * @returns {(req: object, res: object, next: Function) => Promise<unknown>}
 */
export function sessionGrantAuthMiddleware(deps = {}) {
  const d = { ...DEFAULT_DEPS, ...pick(deps, Object.keys(DEFAULT_DEPS)) };
  const env = deps.env || process.env;
  const createDb = typeof deps.createDb === "function" ? deps.createDb : null;
  const store = d.store;
  const projectCheck = d.projectCheck;

  return async function sessionGrantAuth(req, res, next) {
    if (!isSessionPath(req.path)) return next();

    // (2) A relayed (contained-bot) socket is refused before any lookup at all.
    try {
      if (d.isRelayed(req.socket) === true) return refuseSessionGrant(res);
    } catch {
      return refuseSessionGrant(res);
    }
    // Funnel is refused here too (belt and braces: the global middleware already refuses the path).
    const funnel = req.headers && req.headers["tailscale-funnel-request"];
    if (funnel != null && String(funnel).trim() !== "") return refuseSessionGrant(res);

    // A HEADER AND a query id would name two sessions: refuse the request that carries both.
    const rawHeader = req.headers && req.headers["mcp-session-id"];
    const headerSid = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (headerSid != null && String(headerSid).trim() !== "" && typeof req.query?.sessionId === "string" && req.query.sessionId.trim() !== "") {
      return refuseSessionGrant(res);
    }

    // (1) The grant is the ONLY credential on this path.
    const token = sessionGrantBearer(req);
    if (!token) return refuseSessionGrant(res);

    // (4) Find the grant: the store re-read (its cache is keyed on mtime + size) verifies the
    // record MAC, the enums, the expiry, the revocation flag and the tombstones.
    let found;
    try {
      found = store(token, {});
    } catch {
      return refuseSessionGrant(res);
    }
    if (!found || found.ok !== true) return refuseSessionGrant(res);
    const grant = found.grant;
    if (!isGrant(grantActorFor(grant))) return refuseSessionGrant(res);

    // (3) Audience.
    if (grant.audience === "loopback") {
      if (d.peerIsDirectLoopback(req) !== true) return refuseSessionGrant(res);
    } else if (!(typeof d.originOk === "function" && d.originOk(req, grant.audience, env) === true)) {
      return refuseSessionGrant(res);
    }

    // The door the path names must be one the grant was given.
    const door = sessionDoorOf(req.path);
    if (door && !(Array.isArray(grant.doors) && grant.doors.includes(door))) return refuseSessionGrant(res);

    // The project triple must still match an ACTIVE project (id, uuid AND slug).
    const db = createDb ? createDb() : null;
    try {
      const projectVerdict = await projectCheck(db, grant.project);
      if (!projectVerdict || projectVerdict.ok !== true) return refuseSessionGrant(res);
    } catch {
      return refuseSessionGrant(res);
    } finally {
      if (db) { try { db.close(); } catch { /* already closed */ } }
    }

    // (5) Session binding: a session id belongs to the grant that opened it.
    const sid = sessionIdOf(req);
    if (sid) {
      const boundTo = sessionGrantOfSession(sid);
      if (boundTo && boundTo !== grant.id) return refuseSessionGrant(res);
      if (!bindSession(sid, grant.id)) return refuseSessionGrant(res);
    }

    // Admitted. The frozen base actor, the claims a door's callerFor reads, and the door's own
    // token scope so `applyLocalTokenAuth` keeps THIS auth instead of rebuilding an owner's.
    const actor = grantActor({ id: grant.id, projectId: grant.project?.id ?? null, label: grant.label });
    req.sessionGrant = Object.freeze({
      id: grant.id,
      door,
      grant,
      actor,
    });
    req.localTokenAuth = { token: "local-mcp", scope: "session-grant" };
    req.auth = {
      token: "session-grant",
      clientId: grantSessionOwner(grant.id),
      scopes: ["mcp:tools"],
      expiresAt: Math.floor(Date.parse(grant.expires_at) / 1000),
      extra: {
        tokenScope: "session-grant",
        grantId: grant.id,
        projectId: grant.project?.id == null ? null : Number(grant.project.id),
        label: grant.label,
        doors: [...(grant.doors || [])],
      },
    };

    // Bind the session id the transport is ABOUT to hand out, so the next request on it is checked.
    if (typeof res.on === "function") {
      res.on("finish", () => {
        try {
          const assigned = res.getHeader && res.getHeader("mcp-session-id");
          if (assigned != null && String(assigned).trim() !== "") bindSession(String(assigned).trim(), grant.id);
        } catch { /* a response that cannot be inspected binds nothing */ }
      });
    }
    return next();
  };
}

/** The actor a found grant builds (the middleware's own frozen shape, before it hands it on). */
export function grantActorFor(grant) {
  return { kind: "grant", id: grant?.id, projectId: grant?.project?.id ?? null, label: grant?.label ?? null };
}

/**
 * The caller context a `/session` door mount runs its handlers in (`mountMcpServer`'s `callerFor`):
 * the verified grant, never the owner. Mirrors `coreBotDoorCaller`.
 */
export function sessionGrantCaller(req) {
  const extra = req?.auth?.extra;
  if (!extra || extra.tokenScope !== "session-grant" || typeof extra.grantId !== "string") {
    return { caller: null, peer: false, crossHost: false, botId: null, doorScope: null };
  }
  return {
    caller: `grant:${extra.grantId}`,
    grantId: extra.grantId,
    projectId: extra.projectId == null ? null : Number(extra.projectId),
    label: extra.label ?? null,
    doors: Array.isArray(extra.doors) ? extra.doors : [],
    peer: false,
    crossHost: false,
    doorScope: "session-grant",
  };
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) if (source && source[key] !== undefined) out[key] = source[key];
  return out;
}