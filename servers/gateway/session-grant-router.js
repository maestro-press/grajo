/**
 * THE PER-GRANT ROUTER DOOR (#95 PR 2, design §5 "Per door" → "router", R6):
 * `/session/router/mcp`.
 *
 * A connected session gets its own router, and it is deliberately NOT the owner's
 * (`servers/gateway/router.js`, whose behaviour this module never changes). It exposes exactly two
 * tools — `crow_discover` and `crow_tools` — and both are FILTERED TO THE GRANT'S SERVERS BEFORE ANY
 * LOOKUP: a server the grant does not name is never listed, never searched and never called, and no
 * error text and no discovery line ever names one. So "not found" for an ungranted tool reads as if
 * that server did not exist, which is what it is for a connected session.
 *
 * WHAT "THE GRANT'S SERVERS" MEANS (#95 §4, PR 1's rule). The grant record carries
 * `servers: [{id, installed_at}]`, and an entry is usable only while that stamp still equals the
 * hub's CURRENT install stamp of that id (`currentInstallStamps` reads `<CROW_HOME>/installed.json`).
 * A server removed and re-installed under the same id therefore loses its old grant, and the stamp
 * map is re-read ON EACH CALL, so an uninstall takes effect on the next call rather than at the next
 * restart. `grantServersUsable` is the one rule, shared with the store.
 *
 * ALWAYS EXCLUDED, whatever the record says:
 *   - remote Crow instances (`entry.isRemote`): a grant is scoped to THIS instance's servers, and
 *     `instance_id` is refused outright — the owner router's remote-instance rail is not a session's;
 *   - satellite-hosted bundles (`entry.isSatellite`): a satellite's host was pinned for THIS
 *     operator, and its tools are reached with the operator's own satellite signature.
 *
 * AN INSTANCE-WIDE ADD-ON IS GRANTED LIKE ANY OTHER (#95 PR 2, fix round 2). An installed add-on whose
 * server opens Crow's database or the owner's own account at the whole-instance level is on the
 * code-held `GRANT_INSTANCE_WIDE_ADDONS` list — the owner decided such a tick is ALLOWED, with the
 * warning `instanceWideWarning` prints at issue time. So `grantServersUsable` applies the install
 * stamp and nothing else, and the router serves a listed id exactly as it serves any granted server.
 *
 * NONE OF THE OWNER CATEGORIES. `crow_memory`, `crow_projects`, `crow_blog`, `crow_sharing` and
 * `crow_storage` are the owner's own in-process servers (the memory/projects doors are separate, and
 * a grant has its own project-scoped ones); this door mounts none of them and its discovery refuses
 * those category names without listing anything about them.
 *
 * THE ACTOR CRO FORWARDS IS THE GRANT — AND THAT IS ALL IT BUYS. Every call carries
 * `_meta["crow/actor"]` = `{kind:"grant", id, projectId, label}` (the frozen actor the admission
 * chain verified), so a server that reads Crow's actor — a Crow server, or an add-on reviewed as
 * GRANT-AWARE (`GRANT_AWARE_ADDONS`) — sees `grant:<id>` and never the operator. An OUTSIDE add-on
 * on this list is different: it acts with the OWNER'S OWN ACCOUNT for that service (its token, its
 * session), across all the owner's projects, and never reads Crow's actor at all. That is what the
 * issue-time warning says; it is the operator's informed choice, not something this router narrows.
 * The grant is read from the caller context the door's `callerFor` built — never from the request
 * body or a header.
 *
 * ADMISSION IS NOT HERE. `servers/gateway/session-grant-auth.js` owns every `/session/*` path: a
 * `csg_` grant is the only credential, a relayed socket and a Funnel-marked request are refused, the
 * audience and the door-in-`doors` are checked, and the project triple is re-verified. The mount
 * below is wired with `authMiddleware: null` on purpose, so the OAuth fallback and
 * `applyLocalTokenAuth` are not reachable from it: the chain either admitted the request (and set
 * `req.sessionGrant` + `req.auth`) or it answered 401 and never called `next()`.
 *
 * HOST-ONLY: imported by the gateway's boot alone (and by tests). Nothing bot-reachable imports it.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../shared/tool-schema-types.js";
import { isGrant } from "../research/actor.js";
import { currentInstallStamps, grantServersUsable } from "../shared/session-grants.js";
import { connectedServers } from "./proxy.js";
import { currentCaller } from "./caller-context.js";
import { mountMcpServer } from "./routes/mcp.js";
import {
  SESSION_GRANT_DOOR_SCOPE, sessionGrantDoorCaller, sessionGrantDoorMountAuth,
} from "./session-grant-doors.js";

/** The mount prefix and the one door path (design §5, "Paths"). */
export const SESSION_ROUTER_MCP_PREFIX = "/session/router";
export const SESSION_ROUTER_DOOR_PATH = "/session/router/mcp";

/** The two tools this door exposes, and the ONLY two. */
export const SESSION_ROUTER_TOOLS = Object.freeze(["crow_discover", "crow_tools"]);

/**
 * Category names the OWNER router serves that a connected session never gets, named here so the
 * refusal can be one sentence instead of a lookup: none of these is mounted on this door.
 */
export const OWNER_ROUTER_CATEGORIES = Object.freeze([
  "memory", "projects", "blog", "sharing", "storage", "media", "research", "instances",
]);

const text = (t) => ({ content: [{ type: "text", text: t }] });
const refusal = (t) => ({ ...text(t), isError: true });

/** A code the host log may carry: a short upper-case token, never free text. */
const LOGGABLE_CODE = /^[A-Z0-9_]{1,40}$/;
/** A constructor name the host log may carry (`Error`, `TypeError`, `McpError`), never arbitrary text. */
const LOGGABLE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,39}$/;

/**
 * The ONE word this door may log about a failed forwarded call: the error's `code` when it is a short
 * token, else its constructor name, else "Error". Never the message (see the catch below).
 */
function failureCode(error) {
  const code = error?.code;
  if (typeof code === "string" && LOGGABLE_CODE.test(code)) return code;
  const name = error?.constructor?.name;
  return typeof name === "string" && LOGGABLE_NAME.test(name) ? name : "Error";
}

/** A caller context for a request the admission chain did not admit: no grant, no server. */
const NO_CALLER = Object.freeze({ caller: null, peer: false, crossHost: false, botId: null, doorScope: null });

/**
 * The grant this router is being built for, from the caller context. Throws when the context is not
 * this door's — a mount without an admitted grant never builds a router.
 */
function doorGrant(caller) {
  if (!caller || caller.doorScope !== SESSION_GRANT_DOOR_SCOPE || caller.door !== "router") {
    throw new Error("a session router is built only for a request its admission chain admitted");
  }
  if (!isGrant(caller.actor)) throw new Error("a session router is built only for a verified grant");
  return caller.actor;
}

/**
 * The grant's USABLE servers right now: id + the install stamp the grant recorded, matched against
 * the hub's current stamp (an instance-wide add-on is NOT excluded: #95 PR 2, fix round 2).
 * Re-read per call on purpose (see the header).
 *
 * @param {{id: string, installed_at: string}[]} recorded the grant record's `servers`
 * @param {(opts?: object) => object} stampsOf the hub's current stamps
 * @returns {Set<string>}
 */
export function usableGrantServerIds(recorded, stampsOf = () => currentInstallStamps()) {
  let stamps = {};
  try { stamps = stampsOf() || {}; } catch { stamps = {}; }
  return new Set(grantServersUsable({ servers: Array.isArray(recorded) ? recorded : [] }, stamps).map((s) => s.id));
}

/**
 * The entries THIS door may see: granted AND still installed at the recorded stamp, local (never a
 * remote instance) and never a satellite. Filtered BEFORE any tool lookup or listing, so nothing
 * about an ungranted server can leak through a search, a count or an error sentence.
 *
 * @param {Map<string, object>} servers the gateway's `connectedServers`
 * @param {Set<string>} usableIds
 * @returns {[string, object][]} sorted by id
 */
export function grantedEntries(servers, usableIds) {
  const out = [];
  for (const [id, entry] of servers || []) {
    if (!usableIds.has(id)) continue;
    if (!entry || entry.isRemote === true || entry.isSatellite === true) continue;
    out.push([id, entry]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The tool names an entry publishes, as strings. */
function toolNames(entry) {
  return (Array.isArray(entry?.tools) ? entry.tools : []).map((t) => String(t?.name ?? "")).filter(Boolean);
}

/** One line per granted entry for the "available" half of a not-found answer. */
function grantedSummary(entries) {
  return entries.map(([id, entry]) => {
    const names = toolNames(entry);
    return names.length ? `  ${id}: ${names.join(", ")}` : `  ${id}: (no tools published)`;
  }).join("\n");
}

/**
 * Create the router for the grant the admission chain verified.
 *
 * Each call re-reads the hub's install stamps and the gateway's connected servers, so it always
 * reflects what is installed NOW.
 *
 * @param {{caller?: object, servers?: Map<string, object>, stamps?: (opts?: object) => object,
 *   instructions?: string}} [options]
 */
export function createSessionRouterServer(options = {}) {
  const caller = options.caller || currentCaller();
  const grant = doorGrant(caller);
  // The grant's `servers` list travels on the CALLER the admission chain built (it is the record's
  // own list, copied there and never taken from the request); the actor carries the identity.
  const recorded = Array.isArray(caller?.servers) ? caller.servers : [];
  const servers = options.servers || connectedServers;
  const stampsOf = typeof options.stamps === "function" ? options.stamps : () => currentInstallStamps();

  const routerServer = new McpServer(
    { name: "crow-session-router", version: "0.1.0" },
    options.instructions ? { instructions: options.instructions } : undefined,
  );

  /** The entries this call may see (granted, installed, local, not a satellite). */
  const entries = () => grantedEntries(servers, usableGrantServerIds(recorded, stampsOf));

  /** What every forwarded call says about its caller: the frozen grant (see this file's header). */
  const grantMeta = () => ({
    _meta: {
      // `forwardedGrantActor` (servers/research/actor.js) rebuilds this as a frozen, bot-bound grant;
      // a Crow server sees `grant:<id>`, while an outside add-on acts with the OWNER's own account
      // for that service (never Crow's actor) — see this file's header.
      "crow/actor": { kind: "grant", id: grant.id, projectId: grant.projectId, label: grant.label },
    },
  });

  // --- crow_tools: call a tool on one of the grant's servers -----------------

  routerServer.tool(
    "crow_tools",
    "Call a tool on one of the external servers granted to this connected session. Use crow_discover to see which servers and tools that is. Only the servers this session was granted are reachable: a remote Crow instance is never one of them.",
    {
      action: z.string().describe("Tool name, exactly as crow_discover lists it"),
      instance_id: z.string().optional().describe("Refused: this door never reaches a remote Crow instance"),
      params: jsonObject().optional().describe("The tool's parameters, as an object; the tool validates them"),
    },
    async ({ action, params, instance_id } = {}) => {
      // R6: an `instance_id` is refused OUTRIGHT, before any lookup. A connected session reaches this
      // instance's granted servers and nothing else — never a peer, never a satellite.
      if (instance_id != null) {
        return refusal("instance_id is refused: a connected session reaches only the servers granted to it on this Crow, never a remote Crow instance.");
      }
      const granted = entries();
      if (!granted.length) {
        return refusal("No servers are granted to this session, so no tool is available here.");
      }
      for (const [id, entry] of granted) {
        if (!toolNames(entry).includes(String(action))) continue;
        if (entry.status !== "connected" || !entry.client) {
          return refusal(`${id} is not connected right now, so ${action} is not available.`);
        }
        try {
          return await entry.client.callTool({
            name: action,
            arguments: params || {},
            // The forwarded grant actor (see this file's header): a Crow server attributes the call to
            // `grant:<id>`; an outside add-on acts with the owner's own account for that service.
            ...grantMeta(),
          });
        } catch (error) {
          // The caller of this door is a CONNECTED SESSION (a grant), never the owner, and a server or
          // transport exception's message can carry local paths, ports or host names. So the session
          // gets a fixed sentence — `action` matched one of the granted entry's own tool names and `id`
          // is the granted server id, so both are already known to it — and the details go to ONE
          // host-side line for the operator instead (`code` only, never the message).
          console.warn(`[session-router] ${grant.id} call to ${id}/${action} failed (${failureCode(error)})`);
          return refusal(`Error calling ${action} (${id}).`);
        }
      }
      // Not found — the answer names only the servers this session was GRANTED (and only their tools),
      // and never repeats the requested name: an ungranted server's tool must read as if it did not
      // exist on this Crow at all.
      return refusal(`That tool is not granted to this session.\n\nGranted:\n${grantedSummary(granted)}`);
    },
  );

  // --- crow_discover: what this session may reach ----------------------------

  routerServer.tool(
    "crow_discover",
    "List the servers and tools granted to this connected session, and their full parameter schemas. Use it with no arguments, with category \"tools\", or with category \"tools\" and an action name.",
    {
      category: z.string().optional().describe("The granted server's id, or \"tools\" for every granted tool"),
      action: z.string().optional().describe("A tool name, to get its full JSON Schema"),
    },
    async ({ category, action } = {}) => {
      const granted = entries();
      const grantedIds = granted.map(([id]) => id);
      const none = "No servers are granted to this session.";

      if (!category) {
        if (!granted.length) {
          return text(`${none}\n\nThis door exposes only the external servers the operator granted to this session.`);
        }
        const lines = ["Servers granted to this session:"];
        for (const [id, entry] of granted) lines.push(`  ${id} (${toolNames(entry).length} tools)`);
        lines.push("\nUse crow_discover with category \"tools\" for the tool names, or crow_tools to call one.");
        return text(lines.join("\n"));
      }

      // An OWNER category is never served here, and naming one reveals nothing about it.
      if (OWNER_ROUTER_CATEGORIES.includes(String(category).toLowerCase())) {
        return refusal(thisDoorOnly(grantedIds));
      }
      if (String(category) === "tools" || grantedIds.includes(String(category))) {
        const scoped = String(category) === "tools" ? granted : granted.filter(([id]) => id === String(category));
        if (!scoped.length) return text(none);
        if (action) {
          for (const [id, entry] of scoped) {
            const tool = (Array.isArray(entry.tools) ? entry.tools : []).find((t) => String(t?.name ?? "") === String(action));
            if (!tool) continue;
            return text(JSON.stringify({
              name: tool.name,
              description: tool.description ?? "",
              inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
              source: id,
            }, null, 2));
          }
          return refusal(`That tool is not granted to this session.\n\nGranted:\n${grantedSummary(scoped)}`);
        }
        const lines = ["Tools granted to this session:"];
        for (const [id, entry] of scoped) {
          const tools = Array.isArray(entry.tools) ? entry.tools : [];
          lines.push(`\n  ${id}:`);
          if (!tools.length) lines.push("    (no tools published)");
          for (const tool of tools) lines.push(`    - ${tool.name}: ${tool.description || "No description"}`);
        }
        if (!scoped.length) return text(none);
        return text(lines.join("\n"));
      }
      // Anything else (an ungranted server id, a category the owner router has): one sentence that
      // names only what IS granted.
      return refusal(thisDoorOnly(grantedIds));
    },
  );

  /** The one refusal for a category this door does not serve — granted ids only, never another. */
  function thisDoorOnly(grantedIds) {
    const list = grantedIds.length ? grantedIds.join(", ") : "none";
    return `That category is not available to a connected session. This door exposes only the external servers granted to you (${list}); use crow_discover with category "tools".`;
  }

  return routerServer;
}

/**
 * Mount `/session/router/mcp`.
 *
 * `authMiddleware: null` is deliberate, exactly as on the memory/projects/artifacts doors: the
 * `/session/*` admission chain in `index.js` already owns the path, so the mount never runs the peer
 * branch, never reaches the OAuth fallback and never rebuilds an owner auth.
 *
 * @param {{app: object, sessionManager: object, instructions?: string, servers?: Map<string, object>,
 *   stamps?: (opts?: object) => object}} o
 */
export function mountSessionGrantRouterDoor({ app, sessionManager, instructions, servers, stamps } = {}) {
  app.use(SESSION_ROUTER_MCP_PREFIX, sessionGrantDoorMountAuth("router"));
  mountMcpServer(
    app,
    SESSION_ROUTER_MCP_PREFIX,
    () => createSessionRouterServer({ instructions, servers, stamps }),
    sessionManager,
    null,
    null,
    { callerFor: sessionGrantDoorCaller("router") },
  );
}

/** Re-exported so a mount without a chain can be told apart from an admitted one (tests). */
export { NO_CALLER as SESSION_ROUTER_NO_CALLER };