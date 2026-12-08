/**
 * Box files, phase 1: the owner's read tools at `/box-files/mcp`.
 *
 * Three read-only tools over the account the owner connected on the setup page:
 *
 *   - `box_list(folder_id)` — one folder's entries (the root folder is "0", Box's own id for it);
 *   - `box_search(query, limit)` — Box's own search;
 *   - `box_download(file_id)` — a file's name, its size, and its content as base64 when it is at
 *     most 10 MB. The cap is enforced WHILE the body streams, so a file that turns out to be bigger
 *     than its listing said is abandoned mid-flight rather than buffered.
 *
 * Nothing here writes to Box: this phase has no upload, move, copy, delete or share verb, and the
 * module imports nothing that could add one.
 *
 * THE DOOR IS THE OWNER'S, AND `/box-files` IS AN OWNER MOUNT. `boxFilesMountAuth` admits exactly
 * one credential — a request the local token middleware authenticated with the owner's OWN, unscoped
 * local token — on a socket that did not come through the egress relay (a contained bot's only route
 * to loopback). An OAuth bearer, a paired peer's instance token, a path-scoped door token (board,
 * phone, artifacts, …), a relayed socket and a request with no credential at all are all answered
 * `401` before any handler runs. That is exactly the writer's notion of an owner-capable mount, so
 * `/box-files` is listed in `OWNER_MOUNT_PATH` in `scripts/pi-bots/mcp_writer.mjs` and a bot handed a
 * url block to it is refused. `boot/mcp-mounts.js` therefore installs the guard and then a PLAIN
 * `mountMcpServer(app, "/box-files", …)` line, so the writer's owner-mount audit (which derives its
 * list from the boot sources; tests/mcp-writer-owner-mounts.test.js) sees the mount. The
 * programmatic installer at the bottom of this file stays for a caller that mounts the door itself
 * (tests).
 *
 * With no Box credential on the machine every tool answers one fixed sentence instead of reading
 * anything, and Box's own error text never reaches a tool result.
 */
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isRelayedSocket } from "../../shared/bot-doors.js";
import { localOperatorAuth } from "../local-token.js";
import { mountMcpServer } from "../routes/mcp.js";
import {
  BOX_ERROR_TEXT, BoxFilesError, gatewayBoxFilesClient, startBoxFilesKeepAlive,
} from "./client.js";

/** The mount prefix. The door itself answers on `<prefix>/mcp`, `<prefix>/sse`, `<prefix>/messages`. */
export const BOX_FILES_MOUNT_PATH = "/box-files";

/** The one sentence a tool answers when there is no Box credential (or it cannot be read). */
export const BOX_NOT_CONNECTED_TEXT = "Box is not connected.";

/** The download cap: 10 MB of content, then the stream is abandoned. */
export const BOX_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** The tools this mount publishes, and the whole surface of it. */
export const BOX_FILES_TOOL_NAMES = Object.freeze(["box_list", "box_search", "box_download"]);

/** The fields asked of every listing/search entry (size and modified time included). */
const ENTRY_FIELDS = "id,type,name,size,modified_at";

function unauthorized(res) {
  res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "unauthorized" } });
}

/**
 * The guard boot installs in front of the mount (`app.use("/box-files", boxFilesMountAuth())`,
 * the line just before `mountMcpServer(app, "/box-files", …)` in `boot/mcp-mounts.js`).
 *
 * `req.localTokenAuth` is set by `localTokenAuthMiddleware` (servers/gateway/local-token.js) and it
 * is set for EVERY family that verified on that path — so the scope is what tells the owner's own
 * token (no scope) from a path-scoped door token (board, phone, artifacts, the bot doors). Only the
 * unscoped one is the owner.
 */
export function boxFilesMountAuth() {
  return (req, res, next) => {
    // A contained bot reaches loopback only through the egress relay, whose sockets carry its mark:
    // that caller is never the owner, whatever credential it presents.
    if (isRelayedSocket(req.socket)) return unauthorized(res);
    // A paired peer's bearer is its own authority, never this instance's owner.
    if (req.instanceAuth?.instance) return unauthorized(res);
    const auth = req.localTokenAuth;
    if (!auth || auth.token !== "local-mcp" || auth.scope) return unauthorized(res);
    // Pin the owner's own auth for the mount (a --no-auth gateway builds none), so every downstream
    // reader sees a local-operator caller and not an anonymous one.
    req.auth = localOperatorAuth();
    return next();
  };
}

/* ------------------------------------------------------------------- results */

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function notConnected() {
  return { content: [{ type: "text", text: BOX_NOT_CONNECTED_TEXT }], isError: true };
}

/** A refusal carrying one fixed code and Crow's fixed words for it — never Box's. */
function failed(code) {
  const known = Object.hasOwn(BOX_ERROR_TEXT, code) ? code : "request_failed";
  return { content: [{ type: "text", text: JSON.stringify({ error: known, message: BOX_ERROR_TEXT[known] }) }], isError: true };
}

const NOT_CONNECTED_CODES = new Set(["not_connected", "secrets_unreadable"]);

/** One listing/search entry, in a shape a model can read. */
function entryOf(item) {
  if (!item || typeof item !== "object") return null;
  const id = item.id === undefined || item.id === null ? null : String(item.id);
  if (!id) return null;
  const name = typeof item.name === "string" ? item.name : null;
  const type = item.type === "folder" ? "folder" : "file";
  const size = Number(item.size);
  return {
    id,
    name,
    type,
    size: Number.isFinite(size) ? size : null,
    modified_at: typeof item.modified_at === "string" ? item.modified_at : null,
  };
}

/** A Box API answer as JSON, or the fixed error for it. Never keeps the body. */
async function jsonOf(response, code = "request_failed") {
  if (!response || !response.ok) throw new BoxFilesError(code);
  try {
    return await response.json();
  } catch {
    throw new BoxFilesError("request_failed");
  }
}

/** Box ids are numeric strings; anything else never reaches a URL path. */
const ID_RE = /^[0-9]{1,20}$/;

/**
 * Read a file's content under the cap, WHILE it streams: a body larger than the cap is abandoned at
 * the chunk that crosses it, so a mis-sized file can never be buffered into memory.
 */
async function readCapped(response) {
  if (!response || !response.ok) throw new BoxFilesError("request_failed");
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    // A response with no stream (an injected fake in a test): the buffer is all there is.
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > BOX_DOWNLOAD_MAX_BYTES) throw new BoxFilesError("file_too_large");
    return buffer;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > BOX_DOWNLOAD_MAX_BYTES) {
        try { await reader.cancel(); } catch { /* already gone */ }
        throw new BoxFilesError("file_too_large");
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock?.(); } catch { /* already released */ }
  }
  return Buffer.concat(chunks, total);
}

/* --------------------------------------------------------------------- tools */

/**
 * Build the `crow-box-files` MCP server.
 *
 * @param {{client?: object}} [options] `client` is the Box client (tests inject one; the gateway
 *   passes the process-wide client)
 */
export function createBoxFilesServer(options = {}) {
  const client = options.client || gatewayBoxFilesClient();
  const server = new McpServer({ name: "crow-box-files", version: "0.1.0" });

  /** Every handler runs the same way: a missing credential is the fixed sentence, one fixed code. */
  const tool = (name, description, inputSchema, handler) => {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        return await handler(args || {});
      } catch (err) {
        const code = err instanceof BoxFilesError ? err.code : (err && typeof err.code === "string" ? err.code : "request_failed");
        if (NOT_CONNECTED_CODES.has(code)) return notConnected();
        return failed(code);
      }
    });
  };

  tool(
    "box_list",
    "List one Box folder's files and subfolders. `folder_id` defaults to \"0\", the root folder of the account. Read-only.",
    z.object({ folder_id: z.string().optional() }).strict(),
    async (args) => {
      const folderId = args.folder_id === undefined || args.folder_id === "" ? "0" : String(args.folder_id);
      if (!ID_RE.test(folderId)) return failed("not_found");
      const response = await client.boxFetch(
        `/folders/${folderId}/items?limit=100&fields=${encodeURIComponent(ENTRY_FIELDS)}`,
        { method: "GET", headers: { accept: "application/json" } },
      );
      if (response && response.status === 404) return failed("not_found");
      const data = await jsonOf(response);
      const entries = Array.isArray(data?.entries) ? data.entries.map(entryOf).filter(Boolean) : [];
      return ok({ folder_id: folderId, entries });
    },
  );

  tool(
    "box_search",
    "Search the whole Box account for files and folders by name and content. `limit` defaults to 20 (at most 100). Read-only.",
    z.object({ query: z.string(), limit: z.number().int().positive().max(100).optional() }).strict(),
    async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return failed("request_failed");
      const limit = args.limit === undefined ? 20 : Math.min(100, Math.max(1, Number(args.limit) || 20));
      const response = await client.boxFetch(
        `/search?query=${encodeURIComponent(query.slice(0, 500))}&limit=${limit}&type=file,folder&fields=${encodeURIComponent(ENTRY_FIELDS)}`,
        { method: "GET", headers: { accept: "application/json" } },
      );
      const data = await jsonOf(response);
      const entries = Array.isArray(data?.entries) ? data.entries.map(entryOf).filter(Boolean) : [];
      return ok({ query, limit, entries });
    },
  );

  tool(
    "box_download",
    `Read one Box file: its name, its size and its content as base64. Files larger than ${Math.floor(BOX_DOWNLOAD_MAX_BYTES / (1024 * 1024))} MB are refused (the size cap is enforced while the content streams). Read-only.`,
    z.object({ file_id: z.string() }).strict(),
    async (args) => {
      const fileId = args.file_id === undefined || args.file_id === null ? "" : String(args.file_id);
      if (!ID_RE.test(fileId)) return failed("not_found");
      const metaResponse = await client.boxFetch(`/files/${fileId}?fields=${encodeURIComponent(ENTRY_FIELDS)}`, { method: "GET", headers: { accept: "application/json" } });
      if (metaResponse && metaResponse.status === 404) return failed("not_found");
      const meta = await jsonOf(metaResponse);
      const size = Number(meta?.size);
      if (Number.isFinite(size) && size > BOX_DOWNLOAD_MAX_BYTES) return failed("file_too_large");
      const contentResponse = await client.boxFetch(`/files/${fileId}/content`, { method: "GET" });
      if (contentResponse && contentResponse.status === 404) return failed("not_found");
      const buffer = await readCapped(contentResponse);
      return ok({
        id: fileId,
        name: typeof meta?.name === "string" ? meta.name : null,
        size: Number.isFinite(size) ? size : buffer.byteLength,
        content_base64: buffer.toString("base64"),
      });
    },
  );

  return server;
}

/* --------------------------------------------------------------------- mount */

/**
 * Install the door programmatically: the guard, then the MCP mount, then the keep-alive (the daily
 * `refreshed_at` check plus the quiet weekly refresh).
 *
 * Boot does NOT call this: `boot/mcp-mounts.js` installs the guard and the plain
 * `mountMcpServer(app, "/box-files", …)` line itself, so the writer's owner-mount audit can derive
 * the mount from the boot source. This installer stays for a caller that mounts the door on an app of
 * its own (tests), and does the same three things in the same order.
 *
 * @param {object} app
 * @param {{sessionManager: object, authMiddleware: Function|null, peerExposureGate?: Function,
 *   client?: object, startKeepAlive?: boolean, mount?: Function}} deps
 * @returns {{path: string}}
 */
export function installBoxFilesDoor(app, deps = {}) {
  const mount = typeof deps.mount === "function" ? deps.mount : mountMcpServer;
  const client = deps.client || gatewayBoxFilesClient();
  app.use(BOX_FILES_MOUNT_PATH, boxFilesMountAuth());
  mount(app, BOX_FILES_MOUNT_PATH, () => createBoxFilesServer({ client }), deps.sessionManager, deps.authMiddleware ?? null, deps.peerExposureGate);
  if (deps.startKeepAlive !== false) {
    try {
      if (deps.client) client.startKeepAlive();
      else startBoxFilesKeepAlive();
    } catch {
      // The keep-alive is an optimisation for the refresh token's lifetime; a failure to schedule it
      // must never take the tools down.
    }
  }
  return { path: `${BOX_FILES_MOUNT_PATH}/mcp` };
}

export default installBoxFilesDoor;