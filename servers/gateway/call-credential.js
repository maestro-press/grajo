/**
 * WHICH credential a request on an MCP mount arrived on — stated as data, by the mount that
 * authenticated it.
 *
 * WHY this exists. A child the gateway spawns as the OWNER (`CROW_ACTOR_KIND=owner`, the add-on
 * spawn in `proxy.js`) resolves its caller from that marker, and only a per-call narrowing can
 * change it. So a call that carries no actor at all inherits the owner base — fine when the
 * operator's own credential made the request, a privilege hole when anything else did. The tool
 * handlers behind `/router/mcp` and `/tools/mcp` see only `extra.authInfo`, and an OAuth token, a
 * peer bearer and the operator's full local token look alike there, so the classification has to be
 * made where the credential is verified and travel with the request.
 *
 * `routes/mcp.js` `skipAuthForInstance` is that place: it either found `req.instanceAuth` (a paired
 * peer), turned `req.localTokenAuth` into a full local-operator auth (the operator's full MCP token,
 * or one of the path-scoped door tokens, which carry a `scope`), or fell through to the OAuth
 * middleware (the operator's own OAuth client — a relayed socket never reaches it,
 * `bearer-auth.js`). It writes the answer here, on `req.auth`, which the SDK hands to every tool
 * handler as `extra.authInfo`.
 *
 * WHERE it is written matters: NOT inside `authInfo.extra`. That object is the peer-naming and
 * door-claims surface (`peerName`, `remoteActor`, a door's pinned claims), and its exact shape is
 * part of what those callers assert. This is a sibling field, so nothing that reads `extra` sees a
 * new key.
 *
 * The default is NOT the owner: an unmarked request is `null` (`--no-auth` mounts, in-process
 * clients, a middleware that answered without an auth), and every consumer treats "cannot tell" as
 * non-owner. Nothing a caller sends — a header, `_meta`, tool arguments — can produce a mark; it is
 * built on the server side from the verified credential alone.
 */

/** The operator's own credential: the full local MCP token, or a verified owner OAuth client. */
export const OWNER_CREDENTIAL = "owner";

/** A paired Crow instance (`req.instanceAuth`), replied to in the peer form. */
export const PEER_CREDENTIAL = "peer";

/**
 * A path-scoped door token (`req.localTokenAuth.scope`: board, phone, artifacts, secrets,
 * sharing-bot, reports, mail-draft, report-pickup, memory-bot, projects-bot, addon-bot, agent,
 * session-grant). None of them is the operator, whatever the token it carries was minted for.
 */
export const DOOR_CREDENTIAL = "door";

/** The field this module writes on `req.auth` (= `extra.authInfo` in a tool handler). */
export const CALL_CREDENTIAL_KEY = "crowCallCredential";

const CREDENTIALS = new Set([OWNER_CREDENTIAL, PEER_CREDENTIAL, DOOR_CREDENTIAL]);

/**
 * Record the credential class on an authenticated request's `req.auth` (in place: the SDK takes
 * `extra.authInfo` from the SAME object, so this is how a tool handler learns it). Anything else
 * — no auth object, an unknown class — writes nothing, which reads as "cannot tell".
 */
export function markCallCredential(auth, credential) {
  if (!auth || typeof auth !== "object" || !CREDENTIALS.has(credential)) return auth;
  auth[CALL_CREDENTIAL_KEY] = credential;
  return auth;
}

/** The credential class of one tool call, or `null` when the request carried no mark. */
export function callCredential(extra) {
  const value = extra && extra.authInfo ? extra.authInfo[CALL_CREDENTIAL_KEY] : undefined;
  return CREDENTIALS.has(value) ? value : null;
}

/**
 * Did the gateway verify, for THIS call, that it came in on the operator's own credential?
 * True only for the positive mark: a peer, a door token, an unauthenticated mount and anything
 * unmarked answer false, so a caller that cannot be classified is never the owner.
 */
export function isOwnerCallCredential(extra) {
  return callCredential(extra) === OWNER_CREDENTIAL;
}