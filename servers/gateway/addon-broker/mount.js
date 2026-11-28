/**
 * The add-on broker's pass-through MCP server and its mount (design D3b). Host-only.
 *
 * `createAddonPassThroughServer` is a low-level SDK `Server` that forwards the six read/call methods
 * VERBATIM (params and `_meta` as received, results as the child returned them) to the live walled
 * child the broker holds for this (bot, thread, add-on). Nothing is rewritten and nothing is cached:
 * `tools/list` asks the child every time. The add-on's tools are never added to the owner's router.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema, CallToolRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema,
  ListPromptsRequestSchema, GetPromptRequestSchema, ListToolsResultSchema, CallToolResultSchema,
  ListResourcesResultSchema, ReadResourceResultSchema, ListPromptsResultSchema, GetPromptResultSchema,
  McpError, ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import bus from "../../shared/event-bus.js";
import { addonBrokerFlagOn } from "../../shared/addon-broker-flag.js";
import { mountMcpServer } from "../routes/mcp.js";
import { currentCaller } from "../caller-context.js";
import { ADDON_BOT_PREFIX, ADDON_BOT_TOKEN_SCOPE, ADDON_MSG_BUSY, ADDON_MSG_STOPPED, ADDON_MSG_UNAVAILABLE } from "./door.js";

const REFUSAL_TEXT = Object.freeze({
  ADDON_BROKER_BUSY: ADDON_MSG_BUSY,
  ADDON_BROKER_STOPPED: ADDON_MSG_STOPPED,
  ADDON_BROKER_UNAVAILABLE: ADDON_MSG_UNAVAILABLE,
});

const FORWARDS = [
  [ListToolsRequestSchema, "tools/list", ListToolsResultSchema],
  [CallToolRequestSchema, "tools/call", CallToolResultSchema],
  [ListResourcesRequestSchema, "resources/list", ListResourcesResultSchema],
  [ReadResourceRequestSchema, "resources/read", ReadResourceResultSchema],
  [ListPromptsRequestSchema, "prompts/list", ListPromptsResultSchema],
  [GetPromptRequestSchema, "prompts/get", GetPromptResultSchema],
];

const NON_TOOL_METHODS = new Set(["resources/list", "resources/templates/list", "resources/read", "prompts/list", "prompts/get"]);

/** A McpError's own message, without the SDK's "MCP error <code>: " prefix. */
function bareMessage(err) {
  return String(err?.message ?? "").replace(/^MCP error -?\d+: /, "");
}

export function createAddonPassThroughServer({ broker, caller } = {}) {
  if (!broker || typeof broker.acquire !== "function") throw new TypeError("createAddonPassThroughServer: a broker is required");
  if (!caller || typeof caller.botId !== "string" || typeof caller.addonId !== "string") {
    throw new Error("an add-on door server is built only for a request its guard admitted");
  }
  const server = new Server(
    { name: `crow-addon-${caller.addonId}`, version: "1.0.0" },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );

  async function forward(method, params, resultSchema) {
    let client;
    let release = null;
    let allowed = null;
    try {
      // The caller is read PER REQUEST (the guard re-verified the bot just now): the project and the
      // display name are today's, never the ones from when the session opened. It must still be the
      // bot, thread and add-on this session was bound to.
      const cur = currentCaller();
      if (!cur || cur.doorScope !== ADDON_BOT_TOKEN_SCOPE || cur.botId !== caller.botId
        || cur.threadId !== caller.threadId || cur.addonId !== caller.addonId) {
        const e = new Error("caller mismatch");
        e.code = "ADDON_BROKER_UNAVAILABLE";
        throw e;
      }
      // The tools today's verified definition selects (null = all). A call outside it never
      // reaches the broker or the child.
      allowed = cur.allowedTools === null ? null : new Set(Array.isArray(cur.allowedTools) ? cur.allowedTools : []);
      // A per-tool selection covers tools only: resources and prompts are refused too.
      if (allowed && (method === "tools/call" ? !allowed.has(params?.name) : NON_TOOL_METHODS.has(method))) {
        const e = new Error("tool not selected");
        e.code = "ADDON_BROKER_UNAVAILABLE";
        throw e;
      }
      ({ client, release } = await broker.acquire({
        botId: cur.botId, botName: cur.botName, threadId: cur.threadId, addonId: cur.addonId, projectId: cur.projectId,
      }));
    } catch (err) {
      const text = REFUSAL_TEXT[err?.code] || ADDON_MSG_UNAVAILABLE;
      const e = new Error(text);
      e.addonRefusal = text;
      throw e;
    }
    try {
      const result = await client.request({ method, ...(params === undefined ? {} : { params }) }, resultSchema);
      if (method === "tools/list" && allowed && result && Array.isArray(result.tools)) {
        return { ...result, tools: result.tools.filter((t) => t && allowed.has(t.name)) };
      }
      return result;
    } catch (err) {
      if (err instanceof McpError) throw new McpError(err.code, bareMessage(err), err.data);
      const e = new Error(ADDON_MSG_STOPPED);
      e.addonRefusal = ADDON_MSG_STOPPED;
      throw e;
    } finally {
      // The child is busy only while this call runs: its idle timer starts when the last one ends.
      try { release?.(); } catch { /* a release never fails the call */ }
    }
  }

  for (const [requestSchema, method, resultSchema] of FORWARDS) {
    server.setRequestHandler(requestSchema, async (request) => {
      try {
        return await forward(method, request.params, resultSchema);
      } catch (err) {
        if (!err?.addonRefusal) throw err;
        // A refused tool call is a tool-level error the model can read; every other method is a
        // protocol error. Either way the text is one of the three fixed messages.
        if (method === "tools/call") return { isError: true, content: [{ type: "text", text: err.addonRefusal }] };
        throw new McpError(ErrorCode.InternalError, err.addonRefusal);
      }
    });
  }
  return server;
}

/** The caller context the door guard pinned on this request, else a caller-less context. */
export function addonDoorCaller(req) {
  const extra = req?.auth?.extra;
  if (!extra || extra.tokenScope !== ADDON_BOT_TOKEN_SCOPE || typeof extra.botId !== "string" || !extra.botId) {
    return { caller: null, peer: false, crossHost: false, botId: null, doorScope: null };
  }
  return {
    caller: `bot:${extra.botId}`,
    botId: extra.botId,
    botName: extra.botName ?? extra.botId,
    threadId: extra.threadId ?? null,
    addonId: extra.addonId ?? null,
    projectId: extra.projectId ?? null,
    // Absent (a guard that named none) is the empty selection: fail closed.
    allowedTools: extra.allowedTools === null ? null : (Array.isArray(extra.allowedTools) ? [...extra.allowedTools] : []),
    peer: false,
    crossHost: false,
    doorScope: ADDON_BOT_TOKEN_SCOPE,
  };
}

/** The mount's fallback auth: nothing but the door guard's own claims ever admits a request. */
const refuseAll = (req, res) => res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });

/**
 * Mount `/addon-bot/:id` (mcp, sse, messages) behind `auth` (addonBotDoorAuth). Mounts nothing when
 * the instance flag is off, so the path falls through to a plain 404.
 */
export function mountAddonBrokerDoor(app, { broker, sessionManager, auth, env = process.env, authMiddleware = refuseAll } = {}) {
  if (!addonBrokerFlagOn(env)) return;
  // Streamable HTTP only: the SSE pair's advertised path cannot carry the :id param.
  app.all(`${ADDON_BOT_PREFIX}/sse`, (req, res) => res.status(404).end());
  app.all(`${ADDON_BOT_PREFIX}/messages`, (req, res) => res.status(404).end());
  app.use(ADDON_BOT_PREFIX, auth);
  mountMcpServer(app, ADDON_BOT_PREFIX, () => createAddonPassThroughServer({ broker, caller: currentCaller() }), sessionManager, authMiddleware, undefined, { callerFor: addonDoorCaller });
}

/**
 * Reap on a def change: one bot's children for `{bot_id}`, every child for a null or missing id
 * (reapAll: the broker keeps serving; only the gateway's shutdown calls closeAll). Returns unsubscribe.
 */
export function subscribeBrokerToDefChanges(broker, eventBus = bus) {
  const onChange = (payload) => {
    const id = payload && typeof payload === "object" ? payload.bot_id : null;
    const p = typeof id === "string" && id ? broker.reapBot(id) : broker.reapAll();
    Promise.resolve(p).catch((err) => console.warn("[addon-broker] reap on def change failed:", err?.message));
  };
  eventBus.on("pibots:defs-changed", onChange);
  return () => eventBus.off("pibots:defs-changed", onChange);
}

let live = null;

/** Boot: ONE broker, the door, the def-change subscription. Returns the broker, or null when off. */
export async function installAddonBrokerDoor(app, { sessionManager, env = process.env, createBroker, crowHome } = {}) {
  if (!addonBrokerFlagOn(env)) return null;
  const [{ createAddonBroker, defaultReadEntry }, { addonBotDoorAuth }, { resolveCrowHome }] = await Promise.all([
    import("./broker.js"), import("./door.js"), import("../../shared/crow-home.js"),
  ]);
  const home = crowHome || resolveCrowHome();
  const broker = (createBroker || createAddonBroker)({ crowHome: home });
  const unsubscribe = subscribeBrokerToDefChanges(broker);
  mountAddonBrokerDoor(app, {
    broker, sessionManager, env,
    auth: addonBotDoorAuth({ env, crowHome: home, readEntry: defaultReadEntry(home) }),
  });
  live = { broker, unsubscribe };
  return broker;
}

/** Shutdown: stop listening for def changes and close every child. Safe when never installed. */
export async function shutdownAddonBroker() {
  const cur = live;
  live = null;
  if (!cur) return;
  try { cur.unsubscribe(); } catch { /* gone */ }
  try { await cur.broker.closeAll(); } catch { /* already closed */ }
}
