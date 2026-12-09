/**
 * WHAT THE GATEWAY FORWARDS as the caller's actor on a call into an add-on child.
 *
 * Two shapes reach an add-on's MCP client: the router's `crow_tools` dispatch
 * (`servers/gateway/router.js`) and the raw tool surface (`servers/gateway/proxy.js`
 * `createProxyServer`). Both used to forward `peerActorMeta(extra, …)` only — right for a child that
 * resolves its caller from the call, but the add-on the gateway spawns carries the OWNER marker
 * (`CROW_ACTOR_KIND=owner`, `addonStdioEnv`/`addonOwnEnv` with `ownerActor`), and a child with an
 * owner base that receives NOTHING narrowing stays the owner. So a bot narrowed by an
 * `x-crow-actor-*` header or a `_meta` marker reached an owner-marked child with no per-call actor
 * at all and read the operator's data.
 *
 * The entry records the marker at spawn (`entry.ownerActor`, set exactly where the spawn decides
 * `ownerActor`), and this module decides the forward for it:
 *
 *   - NOT owner-marked (an HTTP add-on, a built-in integration, a satellite, a broker child): the
 *     peer form and nothing else, byte-for-byte what it always was.
 *   - owner-marked and a PEER call: the peer form again, including the remote-bot upgrade for an
 *     add-on whose manifest opted in (`entry.remoteBotActor`) — a peer's shape does not change.
 *   - owner-marked, any other caller: whatever the call itself narrows to (`forwardActorMeta`:
 *     a bot header or `_meta` marker), and when the call narrows to nothing the gateway states the
 *     actor ITSELF — nothing that narrows for the operator's own verified credential
 *     (`isOwnerCallCredential`), an explicit `unknown` for everyone else. `_meta` can never WIDEN an
 *     actor (`servers/research/actor.js` `resolveCallActor` builds only a bot or `unknown` from it),
 *     so a caller that could not be classified is narrowed and never handed the child's owner base.
 */
import { forwardActorMeta } from "../research/actor.js";
import { peerActorMeta } from "../shared/peer-label.js";
import { isOwnerCallCredential } from "./call-credential.js";

/**
 * The peer form for one entry: `{kind:"peer", instance, from}` for a paired instance, the remote-bot
 * shape `<bot>@<instance>` when the add-on's own manifest opted in, and `{}` for every other caller.
 * This is exactly the shape both call paths forwarded before, so a non-owner-marked entry keeps it.
 */
function peerForm(extra, entry) {
  return peerActorMeta(extra, { allowRemoteBot: !!(entry && entry.remoteBotActor) });
}

/** What a call to `entry` forwards as its actor. Spread it into `client.callTool({ … })`. */
export function addonCallActor(extra, entry) {
  const peer = peerForm(extra, entry);
  // Every entry that is not the owner's own spawn: unchanged, peers only.
  if (!entry || entry.ownerActor !== true) return peer;
  // The owner's own child, reached by a paired instance: the peer form, as before.
  if (peer._meta) return peer;
  // The owner's own child, reached by anybody else: the caller's own narrowing if it stated one.
  const forwarded = forwardActorMeta(extra);
  if (forwarded._meta) return forwarded;
  // No narrowing in the call. Only a credential the gateway verified here may keep the child's
  // owner base; a peer, a door token, an unauthenticated mount and an unclassifiable request are
  // all narrowed to `unknown`, which `resolveCallActor` in the child resolves to a non-owner.
  return isOwnerCallCredential(extra) ? {} : { _meta: { "crow/actor": { kind: "unknown" } } };
}