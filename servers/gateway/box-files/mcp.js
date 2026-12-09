/**
 * Box files: the owner's Box tools at `/box-files/mcp`.
 *
 * Phase 1 published three READ tools over the account the owner connected on the setup page:
 *
 *   - `box_list(folder_id)` — one folder's entries (the root folder is "0", Box's own id for it);
 *   - `box_search(query, limit)` — Box's own search;
 *   - `box_download(file_id)` — a file's name, its size, and its content as base64 when it is at
 *     most 10 MB. The cap is enforced WHILE the body streams, so a file that turns out to be bigger
 *     than its listing said is abandoned mid-flight rather than buffered.
 *
 * Phase 2a adds four WRITE tools — `box_upload`, `box_new_version`, `box_create_folder`, `box_copy` —
 * and they are published only when the caller asks for them (`writeTools: true`, which boot passes;
 * the phase-1 door's published surface is a pinned list, so a mount that does not ask keeps exactly its
 * three read tools).
 *
 * Phase 2b adds what a task or a comment needs, and they are published only when the caller asks for
 * them (`taskTools: true`, which boot passes — a mount that does not ask keeps exactly the surface it
 * had, which is what makes the phase-1 door's pinned list still a pinned list):
 *
 *   - three FREE reads — `box_file_tasks`, `box_task_assignments`, `box_file_comments` — with no card;
 *   - two STAGING tools — `box_create_task`, `box_comment` — which, exactly like the four file writes,
 *     write NOTHING to Box. Each runs its dry run first (a task that is already on the file for the same
 *     people is a duplicate and is not staged; the same message for other people is "half-assigned" and
 *     the answer names who differs), resolves every person through the OWNER's address book
 *     (`./people.js`) — never a guessed login — reads the file's tasks through every page Box offers
 *     (refusing over the cap rather than answering from a partial list), checks that every assignee can
 *     actually see the file, refuses a comment whose own words carry Box's `@[` mention markup, and
 *     seals the request in `./pending-store.js`.
 *
 * NOTHING THAT WRITES DOES SO FROM HERE. Every write tool STAGES a request in
 * `./pending-store.js` — a sealed record under `<CROW_HOME>/secrets/box-files-pending/` — and answers
 * `{staged: true, id, review_url}` plus the sentence that says the owner must approve it. The write
 * happens only when the owner approves it on `/dashboard/box-files/pending`; the tool's text never
 * claims it happened. One thing that cannot happen at all is the root folder: id "0" is refused here
 * AND again at approve time.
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
import { resolveCrowHome } from "../../shared/crow-home.js";
import { localOperatorAuth } from "../local-token.js";
import { mountMcpServer } from "../routes/mcp.js";
import { t } from "../dashboard/shared/i18n.js";
import {
  BOX_ERROR_TEXT, BoxFilesError, gatewayBoxFilesClient, startBoxFilesKeepAlive,
} from "./client.js";
import {
  BOX_PENDING_MAX_ITEM_BYTES, BOX_PENDING_REVIEW_PATH, stagePendingWrite,
} from "./pending-store.js";
import { matchPerson, peopleForMatching, peopleNameOf } from "./people.js";
import {
  BOX_COMMENT_MENTIONS_MAX, BOX_COMMENT_MESSAGE_MAX, BOX_MENTION_OPEN, BOX_TASK_ASSIGNEES_MAX,
  BOX_TASK_MESSAGE_MAX, diffText, dueDateOf, fileAccess, mentionTokens, messageOf, readFileComments,
  readFileTasks, readTaskAssignments, taskDryRun,
} from "./tasks.js";
import { noteSeenVersion } from "./seen.js";

/** The mount prefix. The door itself answers on `<prefix>/mcp`, `<prefix>/sse`, `<prefix>/messages`. */
export const BOX_FILES_MOUNT_PATH = "/box-files";

/** The one sentence a tool answers when there is no Box credential (or it cannot be read). */
export const BOX_NOT_CONNECTED_TEXT = "Box is not connected.";

/** The download cap: 10 MB of content, then the stream is abandoned. */
export const BOX_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;

/** The tools this mount publishes, and the whole surface of it. */
export const BOX_FILES_TOOL_NAMES = Object.freeze(["box_list", "box_search", "box_download"]);

/**
 * The phase-2a WRITE tools. They are published only when the caller asks for them (`writeTools: true`,
 * which boot passes): they stage a request and never write to Box themselves.
 */
export const BOX_FILES_WRITE_TOOL_NAMES = Object.freeze([
  "box_upload", "box_new_version", "box_create_folder", "box_copy",
]);

/**
 * The phase-2b TASK and COMMENT tools, published only when the caller asks for them (`taskTools: true`,
 * which boot passes). `BOX_FILES_TASK_READ_TOOL_NAMES` are free reads; `BOX_FILES_TASK_WRITE_TOOL_NAMES`
 * only ever stage, never write.
 */
export const BOX_FILES_TASK_READ_TOOL_NAMES = Object.freeze([
  "box_file_tasks", "box_task_assignments", "box_file_comments",
]);
export const BOX_FILES_TASK_WRITE_TOOL_NAMES = Object.freeze(["box_create_task", "box_comment"]);
export const BOX_FILES_TASK_TOOL_NAMES = Object.freeze([
  ...BOX_FILES_TASK_READ_TOOL_NAMES, ...BOX_FILES_TASK_WRITE_TOOL_NAMES,
]);

/**
 * Every sentence the task and comment tools answer with, as fixed English (`tool texts are English`).
 * None of them ever says the write happened: `staged` (2a's) names the page where the OWNER approves.
 *
 * `not_collaborator` and `check_in_box` are NOT new owner-facing copy: they are the dashboard's own
 * approved sentences (`boxFiles.notCollaborator`, `boxFiles.checkInBox`) read through the same lookup,
 * so the tool and the card cannot say two different things about the same refusal.
 */
export const BOX_TASK_TOOL_TEXT = Object.freeze({
  not_in_address_book: (name) => `${name} is not in the Box address book. Nothing was staged.`,
  ambiguous_person: (name) => `More than one person in the Box address book matches ${name}. Use one of their Box logins. Nothing was staged.`,
  not_collaborator: (name) => t("boxFiles.notCollaborator", "en").replace("{name}", () => String(name || "")),
  check_in_box: t("boxFiles.checkInBox", "en"),
  duplicate: "A task with this message and these people is already on that file. Nothing was staged.",
  half_assigned: (diff) => `A task with this message is already on that file for different people: ${diff}. Nothing was staged.`,
  bad_due_date: "due_at must be a real calendar date written as YYYY-MM-DD. Nothing was staged.",
  bad_message: "That message is empty, too long, or carries control characters. Nothing was staged.",
  bad_mentions: "Every @{name} in the message must be one of the mentions, exactly once, and the message may not carry any other @{...} token. Nothing was staged.",
});

/**
 * Every sentence the file WRITE tools can answer with, as fixed English (`tool texts are English`).
 * None of them ever says the write happened: `staged` names the page where the OWNER approves it.
 */
export const BOX_PENDING_TOOL_TEXT = Object.freeze({
  staged: (reviewUrl) => `Nothing has been written to Box. The owner approves this at ${reviewUrl}.`,
  root: "Crow does not write to the root folder. Choose a folder inside it.",
  base64: "The content must be base64: send the file's bytes as content_base64.",
  too_large: "That file is too large for one upload. Split it, or upload it in Box itself.",
  workspace_path: "Reading a file from the workspace is not available yet. Send its bytes as content_base64.",
  caps: "Too many Box changes are waiting for the owner's approval. Nothing was staged.",
  caps_bytes: "Too many Box changes are waiting for the owner's approval. Nothing was staged.",
  target: "That request is not one Crow can stage. Check the folder or file id and the name.",
  store: "Crow could not stage that change. Nothing was written to Box.",
  seal: "Crow could not stage that change securely. Nothing was written to Box.",
});

/** The fields asked of every listing/search entry (size and modified time included). */
const ENTRY_FIELDS = "id,type,name,size,modified_at";
/**
 * The fields a DOWNLOAD's metadata read asks for: `file_version` is the version Crow records in the seen
 * ledger, so a later new version is approved against something Crow actually saw.
 */
const DOWNLOAD_FIELDS = `${ENTRY_FIELDS},file_version`;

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

/** Phase 2b's reads answer COMPACT JSON: one line per result, so a page of tasks costs few tokens. */
function compact(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function notConnected() {
  return { content: [{ type: "text", text: BOX_NOT_CONNECTED_TEXT }], isError: true };
}

/** A refusal carrying one fixed code and Crow's fixed words for it — never Box's. */
function failed(code) {
  const known = Object.hasOwn(BOX_ERROR_TEXT, code) ? code : "request_failed";
  return { content: [{ type: "text", text: JSON.stringify({ error: known, message: BOX_ERROR_TEXT[known] }) }], isError: true };
}

/** A refusal carrying one fixed sentence, never Box's. `code` is a fixed word the AI can act on. */
function refused(text, code = "refused") {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message: text }) }], isError: true };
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

/** A Box id as a tool argument: a numeric string or a safe integer, and nothing else. */
const BOX_ID_INPUT = z.union([z.string(), z.number().int()]).describe("A numeric Box id, as a string or a number.");

/** A tool's id argument, as the numeric string a URL path may carry ("" when it is not one). */
function idOf(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? String(value) : "";
  const text = typeof value === "string" ? value.trim() : "";
  return ID_RE.test(text) ? text : "";
}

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
 * @param {object} [options]
 * @param {object} [options.client] the Box client (tests inject one; the gateway passes the process-wide client)
 * @param {boolean} [options.writeTools] publish the four phase-2a STAGING tools as well as the readers
 * @param {boolean} [options.taskTools] publish phase-2b's three free reads and two STAGING tools
 * @param {string|(() => string)} [options.crowHome] this instance's home (the pending records' directory)
 * @param {Function} [options.notify] the bell seam (`({id, op, groupKey, actionUrl}) => Promise`)
 * @param {number} [options.maxUploadBytes] the decoded content cap (a test seam; 50 MB in production)
 */
export function createBoxFilesServer(options = {}) {
  const client = options.client || gatewayBoxFilesClient();
  const homeOf = () => (typeof options.crowHome === "function" ? options.crowHome() : options.crowHome) || resolveCrowHome();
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
      const metaResponse = await client.boxFetch(`/files/${fileId}?fields=${encodeURIComponent(DOWNLOAD_FIELDS)}`, { method: "GET", headers: { accept: "application/json" } });
      if (metaResponse && metaResponse.status === 404) return failed("not_found");
      const meta = await jsonOf(metaResponse);
      const size = Number(meta?.size);
      if (Number.isFinite(size) && size > BOX_DOWNLOAD_MAX_BYTES) return failed("file_too_large");
      const contentResponse = await client.boxFetch(`/files/${fileId}/content`, { method: "GET" });
      if (contentResponse && contentResponse.status === 404) return failed("not_found");
      const buffer = await readCapped(contentResponse);
      // WHAT CROW SAW. The version recorded here is what a later `box_new_version` is sealed against, so
      // a colleague's edit between this download and the approval is an "unrecorded change" the owner is
      // told about — not a silent overwrite. A ledger that cannot be written never fails the download.
      const versionId = meta?.file_version?.id;
      if (versionId !== undefined && versionId !== null && String(versionId) !== "") {
        try {
          await noteSeenVersion({
            crowHome: homeOf(),
            fileId,
            versionId: String(versionId),
            sha1: typeof meta?.sha1 === "string" ? meta.sha1 : null,
          });
        } catch {
          // The download itself succeeded; the ledger is the next approval's problem, not this call's.
        }
      }
      return ok({
        id: fileId,
        name: typeof meta?.name === "string" ? meta.name : null,
        size: Number.isFinite(size) ? size : buffer.byteLength,
        content_base64: buffer.toString("base64"),
      });
    },
  );

  /* ------------------------------------------------------- staging helpers */

  /** Root is never a write target (Box refuses it, and so does this). */
  const isRoot = (id) => String(id ?? "").trim() === "0";

  const stagedAnswer = (staged) => {
    const reviewUrl = `${BOX_PENDING_REVIEW_PATH}/${staged.id}`;
    return ok({
      staged: true,
      id: staged.id,
      review_url: reviewUrl,
      message: BOX_PENDING_TOOL_TEXT.staged(reviewUrl),
    });
  };

  const stageFailure = (code) => refused(BOX_PENDING_TOOL_TEXT[code] || BOX_PENDING_TOOL_TEXT.store, code);

  /** Stage one request; the store owns the seals, the caps and the idempotency. */
  const stage = async (op, target, bytes) => {
    const staged = await stagePendingWrite({
      crowHome: homeOf(),
      op,
      target,
      bytes,
      requestedBy: { kind: "owner", label: "Box tools" },
      ...(options.notify === undefined ? {} : { notify: options.notify }),
    });
    if (!staged.ok) return stageFailure(staged.code);
    return stagedAnswer(staged);
  };

  /* ------------------------------------------------------------------ write tools */

  /**
   * Register the four STAGING tools. Not one of them calls Box: each seals a request in the owner's
   * pending directory and hands back the page where the owner approves it.
   */
  if (options.writeTools === true) {
    const maxUploadBytes = Number(options.maxUploadBytes) > 0 ? Number(options.maxUploadBytes) : BOX_PENDING_MAX_ITEM_BYTES;

    /** The bytes a caller handed over, or the fixed sentence that says why they cannot be used. */
    const decodeContent = (value) => {
      const raw = typeof value === "string" ? value.replace(/\s+/g, "") : "";
      if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return { error: "base64" };
      const bytes = Buffer.from(raw, "base64");
      // A round trip is the strictness that matters: `Buffer.from` silently drops what it cannot read.
      if (bytes.length === 0 || bytes.toString("base64") !== raw) return { error: "base64" };
      if (bytes.length > maxUploadBytes) return { error: "too_large" };
      return { bytes };
    };

    tool(
      "box_upload",
      "Save a NEW file into a Box folder. Nothing is written to Box by this call: it stages the request and the owner approves it. `content_base64` is the file's bytes (at most 50 MB).",
      z.object({
        parent_id: z.string(),
        name: z.string(),
        content_base64: z.string().optional(),
        workspace_path: z.string().optional(),
      }).strict(),
      async (args) => {
        if (isRoot(args.parent_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        if (args.workspace_path !== undefined && args.content_base64 === undefined) {
          return refused(BOX_PENDING_TOOL_TEXT.workspace_path, "workspace_path");
        }
        const decoded = decodeContent(args.content_base64);
        if (!decoded.bytes) return refused(BOX_PENDING_TOOL_TEXT[decoded.error], decoded.error);
        return stage("upload", { parent_id: String(args.parent_id), name: args.name }, decoded.bytes);
      },
    );

    tool(
      "box_new_version",
      "Replace an EXISTING Box file with a new version. Nothing is written to Box by this call: it stages the request and the owner approves it. `content_base64` is the new bytes (at most 50 MB).",
      z.object({ file_id: z.string(), content_base64: z.string() }).strict(),
      async (args) => {
        if (isRoot(args.file_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        const decoded = decodeContent(args.content_base64);
        if (!decoded.bytes) return refused(BOX_PENDING_TOOL_TEXT[decoded.error], decoded.error);
        return stage("new_version", { file_id: String(args.file_id) }, decoded.bytes);
      },
    );

    tool(
      "box_create_folder",
      "Create a folder in Box. Nothing is written to Box by this call: it stages the request and the owner approves it.",
      z.object({ parent_id: z.string(), name: z.string() }).strict(),
      async (args) => {
        if (isRoot(args.parent_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        return stage("create_folder", { parent_id: String(args.parent_id), name: args.name }, null);
      },
    );

    tool(
      "box_copy",
      "Copy a Box file into another folder. Nothing is written to Box by this call: it stages the request and the owner approves it.",
      z.object({ file_id: z.string(), parent_id: z.string(), name: z.string().optional() }).strict(),
      async (args) => {
        if (isRoot(args.file_id) || isRoot(args.parent_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        return stage("copy", {
          file_id: String(args.file_id),
          parent_id: String(args.parent_id),
          ...(args.name === undefined ? {} : { name: args.name }),
        }, null);
      },
    );
  }

  /* ---------------------------------------------------- phase 2b: tasks, comments */

  if (options.taskTools === true) {
    /**
     * Resolve what the AI named against the OWNER's address book, one at a time, in the order it named
     * them. The first miss refuses the whole call: nothing is ever staged for a partially known set of
     * people, and a login is never guessed.
     *
     * @returns {{ok: true, logins: string[], people: Array<{name: string, login: string}>}
     *   | {ok: false, answer: object}}
     */
    const resolvePeople = (names) => {
      const { people } = peopleForMatching({ crowHome: homeOf() });
      const logins = [];
      for (const name of names) {
        const match = matchPerson({ people, value: name });
        if (!match.ok) {
          const text = match.code === "ambiguous"
            ? BOX_TASK_TOOL_TEXT.ambiguous_person(String(name || ""))
            : BOX_TASK_TOOL_TEXT.not_in_address_book(String(name || ""));
          return {
            ok: false,
            answer: refused(text, match.code === "ambiguous" ? "ambiguous_person" : "not_in_address_book"),
          };
        }
        if (!logins.includes(match.person.login)) logins.push(match.person.login);
      }
      return { ok: true, logins, people };
    };

    /* ------------------------------------------------------------------ reads */

    tool(
      "box_file_tasks",
      "List the tasks on one Box file: each task's id, action, message, completion rule and due date. Read-only.",
      z.object({ file_id: BOX_ID_INPUT }).strict(),
      async (args) => {
        const fileId = idOf(args.file_id);
        if (!fileId) return failed("not_found");
        const tasks = await readFileTasks({ client, fileId });
        return compact({ file_id: fileId, tasks });
      },
    );

    tool(
      "box_task_assignments",
      "List who is assigned to one Box task, and whether each person has completed it. Read-only.",
      z.object({ task_id: BOX_ID_INPUT }).strict(),
      async (args) => {
        const taskId = idOf(args.task_id);
        if (!taskId) return failed("not_found");
        // EVERY page of the assignments, not just Box's first one of a hundred.
        const assignments = await readTaskAssignments({ client, taskId });
        return compact({ task_id: taskId, assignments });
      },
    );

    tool(
      "box_file_comments",
      "List the comments on one Box file: the message, the message with its mentions, who wrote it and when. Read-only.",
      z.object({ file_id: BOX_ID_INPUT }).strict(),
      async (args) => {
        const fileId = idOf(args.file_id);
        if (!fileId) return failed("not_found");
        const comments = await readFileComments({ client, fileId });
        return compact({ file_id: fileId, comments });
      },
    );

    /* --------------------------------------------------------------- staging */

    tool(
      "box_create_task",
      "Ask people to review or complete one Box file. Nothing is written to Box by this call: it checks the file's existing tasks, resolves every assignee in the owner's Box address book, and stages the request for the owner to approve. Box emails each assignee as soon as the request is approved.",
      z.object({
        file_id: BOX_ID_INPUT,
        action: z.enum(["review", "complete"]),
        message: z.string().min(1).max(BOX_TASK_MESSAGE_MAX),
        due_at: z.string().optional().describe("The due date as YYYY-MM-DD."),
        completion_rule: z.enum(["all_assignees", "any_assignee"]).optional(),
        assignees: z.array(z.string()).min(1).max(BOX_TASK_ASSIGNEES_MAX),
      }).strict(),
      async (args) => {
        if (isRoot(args.file_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        const fileId = idOf(args.file_id);
        if (!fileId) return failed("not_found");
        const message = messageOf(args.message, BOX_TASK_MESSAGE_MAX);
        if (!message) return refused(BOX_TASK_TOOL_TEXT.bad_message, "message");
        const due = dueDateOf(args.due_at);
        if (!due.ok) return refused(BOX_TASK_TOOL_TEXT.bad_due_date, "due_at");
        const resolved = resolvePeople(args.assignees);
        if (!resolved.ok) return resolved.answer;

        // EVERY ASSIGNEE MUST BE ABLE TO SEE THE FILE, and this is the same read approve performs: the
        // file's own parent folder's people (its owner counts). An assignment is an email Box sends to
        // somebody the owner picked, so a person who cannot open the file is refused here — nothing is
        // staged for a set of people Box would bounce.
        const access = await fileAccess({ client, fileId, logins: resolved.logins });
        if (!access.ok) {
          return refused(
            BOX_TASK_TOOL_TEXT.not_collaborator(peopleNameOf({ people: resolved.people, login: access.login })),
            "not_collaborator",
          );
        }

        // THE DRY RUN, before anything is staged: a task already on the file for the same people is not
        // sent again, and the same message for other people is refused with the names that differ.
        // A file with more tasks than one dry run may read is not "clear": the answer is the approved
        // "check it in Box" sentence, never a partial list that could call a duplicate new.
        let dry;
        try {
          dry = await taskDryRun({ client, fileId, message, logins: resolved.logins });
        } catch (err) {
          if (err instanceof BoxFilesError && err.code === "too_many_tasks") {
            return refused(BOX_TASK_TOOL_TEXT.check_in_box, "read_back");
          }
          throw err;
        }
        if (!dry.ok) {
          if (dry.code === "duplicate_task") return refused(BOX_TASK_TOOL_TEXT.duplicate, "duplicate_task");
          const diff = diffText({
            added: dry.added,
            missing: dry.missing,
            nameOf: (login) => peopleNameOf({ people: resolved.people, login }),
          });
          return refused(BOX_TASK_TOOL_TEXT.half_assigned(diff), "half_assigned");
        }

        return stage("task", {
          file_id: fileId,
          action: args.action,
          message,
          due_at: due.value,
          completion_rule: args.completion_rule === undefined ? "all_assignees" : args.completion_rule,
          assignees: resolved.logins,
        }, null);
      },
    );

    tool(
      "box_comment",
      "Comment on one Box file, optionally mentioning people. Write @{name} in the message where each mention goes and list the same names in `mentions`; every mention is resolved in the owner's Box address book. Nothing is written to Box by this call: it stages the request for the owner to approve, and Box emails each mentioned person as soon as it is approved.",
      z.object({
        file_id: BOX_ID_INPUT,
        message: z.string().min(1).max(BOX_COMMENT_MESSAGE_MAX),
        mentions: z.array(z.string()).max(BOX_COMMENT_MENTIONS_MAX).optional(),
      }).strict(),
      async (args) => {
        if (isRoot(args.file_id)) return refused(BOX_PENDING_TOOL_TEXT.root, "root");
        const fileId = idOf(args.file_id);
        if (!fileId) return failed("not_found");
        const message = messageOf(args.message, BOX_COMMENT_MESSAGE_MAX);
        if (!message) return refused(BOX_TASK_TOOL_TEXT.bad_message, "message");
        const named = Array.isArray(args.mentions) ? args.mentions : [];
        const resolved = resolvePeople(named);
        if (!resolved.ok) return resolved.answer;

        // The message's own `@{name}` tokens ARE the mention list: every token names exactly one of the
        // mentions, every mention is named exactly once, and no other token exists. A message that
        // disagrees with its mentions is refused while it is still only a request.
        const { tokens, malformed } = mentionTokens(message);
        const normal = (value) => String(value || "").trim().toLowerCase();
        const tokenNames = tokens.map((token) => normal(token.inner));
        const mentionNames = named.map(normal);
        const tokensAgree = !malformed
          && tokenNames.length === mentionNames.length
          && tokenNames.every((name) => mentionNames.includes(name))
          && mentionNames.every((name) => tokenNames.filter((token) => token === name).length === 1);
        // AND NO TAG CROW DID NOT BUILD. Box reads `@[<id>:<name>]` as a mention, so a literal `@[` in
        // the owner's own words is a tag for somebody the owner never saw on the card: refused here,
        // beside the token check, and refused again at approve (`approveComment`), where the tags the
        // build produced are also COUNTED against the sealed mentions. The check reads the NFKC form and
        // not only the raw text: a fullwidth or small `@`/`[` READS as the markup and NFKC-folds onto it,
        // and `messageOf` has already refused those six code points outright. The refusal reuses the
        // message's own approved sentence — no new wording.
        if (!tokensAgree || message.normalize("NFKC").includes(BOX_MENTION_OPEN)) {
          return refused(BOX_TASK_TOOL_TEXT.bad_mentions, "mentions");
        }

        return stage("comment", { file_id: fileId, message, mentions: resolved.logins }, null);
      },
    );
  }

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
 *   client?: object, writeTools?: boolean, taskTools?: boolean, startKeepAlive?: boolean,
 *   mount?: Function}} deps
 * @returns {{path: string}}
 */
export function installBoxFilesDoor(app, deps = {}) {
  const mount = typeof deps.mount === "function" ? deps.mount : mountMcpServer;
  const client = deps.client || gatewayBoxFilesClient();
  app.use(BOX_FILES_MOUNT_PATH, boxFilesMountAuth());
  mount(app, BOX_FILES_MOUNT_PATH, () => createBoxFilesServer({
    client,
    ...(deps.writeTools === true ? { writeTools: true } : {}),
    ...(deps.taskTools === true ? { taskTools: true } : {}),
    ...(deps.writeTools === true || deps.taskTools === true
      ? { crowHome: deps.crowHome, notify: deps.notify }
      : {}),
  }), deps.sessionManager, deps.authMiddleware ?? null, deps.peerExposureGate);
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