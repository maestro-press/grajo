/**
 * Board MCP server — Track 1 Task 6 (D-T1.1). The gateway's board_* verb
 * surface, thin over the Task 2/3 service layer (servers/gateway/board/
 * {card,plan,result}-service.js). Mounted at /board/mcp (+ /board/sse,
 * /board/messages) by boot/mcp-mounts.js on the same mountMcpServer rail as
 * every other core server. Auth is token-only (local token OR the board
 * token, both validated in local-token.js) — there is no cookie leg.
 *
 * ONE implementation serves three callers (Casey's sessions, the dashboard's
 * shared service layer, and bots) — this file itself only needs to serve the
 * MCP wire protocol; the dashboard talks to the SAME services via its own
 * HTTP routes (bot-board-api.js), never through this mount.
 *
 * Card vs item dispatch (D-T1.8 merged-id-space guard): every verb that
 * takes a single `id`/`item_id` and could name either kind (get/update/move/
 * archive/unarchive) probes `tasks_items.board_id` ONCE (probeKind) and
 * dispatches to the card-service or item-service half accordingly — never a
 * bare-id write, per card-service.js's own invariant.
 *
 * Actor resolution (D-T1.3): resolveActor(extra) reads `extra.authInfo` (the
 * MCP SDK's alias for the mount's req.auth — see routes/mcp.js/local-token.js)
 * and `extra.requestInfo.headers` (verified: shared/protocol.js passes both
 * through to every tool handler; streamableHttp.js's underlying
 * webStandardStreamableHttp.js builds requestInfo.headers from the raw HTTP
 * headers, sse.js does the same). Default actor is 'session'. A caller whose
 * auth is token-based (authInfo.clientId === 'local-mcp' — true for BOTH the
 * full local token and the path-scoped board token, since both synthesize the
 * same req.auth via local-token.js's localOperatorAuth()) MAY override to a
 * 'bot' actor via X-Crow-Actor-Kind: bot + X-Crow-Actor-Id + X-Crow-Job-Id.
 * Any non-token caller (OAuth, peer-instance) always gets 'session' — headers
 * are never honored off the token rail. A 'session' actor also carries the
 * credential that authenticated it (`clientId`, and `tokenScope` for a
 * path-scoped token), because card-service.js's create rows record that caller:
 * 'session' alone cannot tell the operator's full local token from a peer's or
 * an OAuth client's request, and board_dispatch_card must (cardCreatorVerdict).
 *
 * #95 PR 2 — a CONNECTED SESSION (`/session/board/mcp`). A request the gateway's `/session/*`
 * admission chain admitted arrives with `authInfo.extra.tokenScope === 'session-grant'`, and
 * resolveActor answers `{kind:'grant', id, projectId, label}` from that scope BEFORE any actor
 * header is read (and independently of `clientId`: the chain records the session owner as
 * `grant:<id>` so one MCP session id can never be shared with another grant). A grant is scoped
 * exactly like an agent token: the eleven AGENT_TOOLS verbs and `agent_refused` for every other
 * verb, a project list that is exactly the grant's project (`agentProjectIds`), and an omitted
 * project meaning its home. It is NEVER the operator: every owner-only guard below asks the
 * POSITIVE rule (`isOwner`), so a grant is refused like a bot or an agent, and its writes are
 * attributed to `grant:<id>` (board_mutations records the bot row kind with that id, because the
 * column CHECK allows no grant kind; the version history author is `grant:<id>` too).
 *
 * S5 (2026-10-02): the bot's id and job id are honoured ONLY with a valid
 * X-Crow-Actor-Sig (scripts/pi-bots/actor-sig.mjs signBoardActor, keyed by
 * the gateway's per-boot in-memory key). Every token holder is a bot or the
 * operator, and the board token sits in every bot's .mcp.json, so an unsigned
 * id proves nothing. Rules:
 *  - signed bot headers → { kind:'bot', id, jobId } (attribution + the
 *    result-service lock exemption);
 *  - bot headers with a missing/bad signature, or no verifier injected (fail
 *    closed) → UNATTRIBUTED { kind:'bot', id:null, jobId:null }: no lock
 *    exemption, no attribution to any bot;
 *  - the BOARD token (tokenScope 'board') with no actor headers → also
 *    unattributed: that token is only ever handed to bots, so stripping the
 *    headers must not turn a bot into the owner 'session';
 *  - the operator's full local token with no actor headers → 'session'.
 *
 * board_dispatch_card (queue item 22): the owner's ONLY here-verb is the full
 * local token, never the board token (it is minted into every bot's .mcp.json),
 * never a peer or OAuth client, never a bot actor — see
 * assertOwnerDispatchCaller. The card must also have been CREATED BY THE OWNER
 * (cardCreatorVerdict reads the card's first board_mutations `create` row; no
 * row = unknown creator = refused, and a `session` row counts only when it
 * records the operator's own token as its caller). The dispatch itself is
 * give-service's giveCard, the same function POST
 * /dashboard/perch-api/cards/:id/give runs, so the two paths can never gate
 * differently. The turn the dispatch STARTS is never the owner's (principal
 * "other"): a bearer token is not a dashboard session, so the bot works the card
 * as it would for a non-owner request.
 *
 * Error idiom: every service throws `Object.assign(new Error(msg), {code,
 * http})` (card-service.js's `fail()`). `tool()` below catches that and
 * returns an MCP `isError: true` result with text `[<http> <code>] <msg>` —
 * board_report_result's 409s MUST surface this way (Task 7's bridge-side
 * session-done detection scans pi.toolCalls() for a non-error
 * board_report_result call; a refused report must never look like a success).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { jsonObject } from "../shared/tool-schema-types.js";
import { createDbClient } from "../db.js";
import { isVoiceBotId } from "../shared/voice-bot.js";
import { carriesHomeCopy, HOME_LOCATION_REFUSAL } from "../shared/home-guard.js";
import { readVerifiedBotDef } from "../shared/bot-def-store.js";
import { botDefRefusalAlarm } from "../shared/bot-def-mac.js";
import { activeProjectWhere } from "../shared/shell-items.js";
import { tasksDbPath } from "../../scripts/pi-bots/instance-paths.mjs";
import {
  resolveBoardDef, resolveSlugBoardDef,
} from "./routes/board-defs.js";
import {
  getCard, getItem, createCard, updateCard, moveCard,
  archiveCard, unarchiveCard, moveItem, updateItem, archiveItem, unarchiveItem,
  createItem,
} from "./board/card-service.js";
import { getCurrentPlan, listPlans, savePlan, approvePlan } from "./board/plan-service.js";
import { reportResult, decideResult, listResults } from "./board/result-service.js";
import { askDecision, notifyBatch } from "./board/decision-service.js";
import { assertAssignableBot } from "./board/bot-lookup.js";
import { resolveCrowHome } from "../shared/crow-home.js";
import { readAgentBoardProjects, warnAgentBoardScope } from "../shared/agent-board-scope.js";
import { offerCard } from "./board/offer-service.js";
// Queue item 22: board_dispatch_card is the board MCP's thin front for the
// dashboard's "Give to…" core — never a second copy of it.
import { loadDispatchableCard, giveCard } from "./board/give-service.js";
import { withWriteContext, botActorWriteContext } from "../shared/history/write-context.js";
// #95 R3: positive owner identification. `isOwner` refuses every kind it does not know, so a
// connected session's `grant` actor is never promoted to the operator by a default branch.
import { isGrant, isOwner } from "../research/actor.js";

const TASKS_DB = tasksDbPath();

function fail(msg, code, http) {
  return Object.assign(new Error(msg), { code, http });
}

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data === undefined ? {} : data, null, 2) }] };
}

function errResult(e) {
  const http = e && e.http ? e.http : 500;
  const code = e && e.code ? e.code : "error";
  const msg = (e && e.message) || String(e);
  return { content: [{ type: "text", text: `[${http} ${code}] ${msg}` }], isError: true };
}

/**
 * The owner's home location never enters the board (design 23e §6): a card's text is dispatched to
 * bots, stored and synced, so a create/edit/report whose fields carry the saved street is REFUSED
 * with the design's one fixed sentence. A no-op when the gateway has installed no home location.
 */
function assertNoHomeLocation(fields) {
  if (carriesHomeCopy(fields)) throw fail(HOME_LOCATION_REFUSAL, "home_location", 400);
}

/** Register one board_* tool: `fn(args, extra)` returns plain data on success
 *  (wrapped in `ok()`) or throws a `{code,http}` error (wrapped in
 *  `errResult()` → MCP isError). Centralizes the try/catch so every verb
 *  below is a one-liner.
 *
 *  `resolveActor` (optional) wraps the handler in the version-history write
 *  context the resolved actor implies (Task 2 of the version history design): a
 *  VERIFIED bot's write — even one the tool makes through the gateway's own DB
 *  client — is attributed to that bot and its job, so history can show the job
 *  and undo it later. An unverified actor, or the operator's token, yields no
 *  context and the write stays 'unattributed': a bearer token alone never makes
 *  a write the owner's. */
function registerTool(server, name, description, schema, fn, resolveActor) {
  server.tool(name, description, schema, async (args, extra) => {
    try {
      const run = () => fn(args, extra);
      let ctx = null;
      if (typeof resolveActor === "function") {
        let who = null;
        try { who = resolveActor(extra); } catch { who = null; }
        // The agent board token reaches only the named verbs; every other tool is refused here,
        // before its handler (and so before any argument is looked at). A CONNECTED SESSION's
        // `grant` actor gets the same eleven verbs (design §5, "board": "agent semantics"): it is a
        // trusted AI session, not the operator, so an owner verb answers `agent_refused` for it too.
        if (who && isAgentScoped(who) && !AGENT_TOOLS.has(name)) {
          throw fail(
            isGrant(who)
              ? `${name} is not available to a connected session; the operator decides this`
              : `${name} is not available to an agent token; the operator decides this`,
            "agent_refused", 403,
          );
        }
        try { ctx = botActorWriteContext(who); } catch { ctx = null; }
      }
      return ok(await (ctx ? withWriteContext(ctx, run) : run()));
    } catch (e) {
      return errResult(e);
    }
  });
}

// ---- actor resolution (D-T1.3) ----

function headerValue(headers, key) {
  const v = headers ? headers[key] : undefined;
  const s = Array.isArray(v) ? v[0] : v;
  return s == null ? null : String(s);
}

const UNATTRIBUTED_BOT = Object.freeze({ kind: "bot", id: null, jobId: null });

// ---- the agent board token (trusted AI sessions) ----

/**
 * Does the board treat this actor's card scope as an AGENT's: the trusted-AI-session rule, one
 * closed list of projects and no tracker boards?
 *
 * A connected session's `grant` actor (#95, design §5) is scoped exactly like an agent token, except
 * that its list is the ONE project the grant was issued for instead of the owner file's list. Being
 * an explicit predicate keeps every site below honest: `grant` never rides in on a default.
 */
function isAgentScoped(actor) {
  return !!actor && (actor.kind === "agent" || isGrant(actor));
}

/** The verbs an agent token (and a connected session's grant) may call. Everything else on this
 *  mount is refused for it. Briefings are instance-wide (not project-scoped), so they stay out. */
export const AGENT_TOOLS = Object.freeze(new Set([
  "board_list_boards", "board_list_items", "board_get_item", "board_create_item", "board_update_item",
  "board_move_item", "board_archive_item", "board_unarchive_item", "board_ask_decision",
  "board_notify_decisions", "board_get_plan",
]));

const AGENT_LABEL_RE = /^[A-Za-z0-9._-]{1,40}$/;

/** The attribution label from X-Crow-Agent: trimmed, at most 40 of [A-Za-z0-9._-], else "agent". */
export function agentLabel(raw) {
  const v = raw == null ? "" : String(raw).trim();
  return AGENT_LABEL_RE.test(v) ? v : "agent";
}

/** Project ids an agent actor may touch: the entries `{id, uuid, slug}` in
 *  `<CROW_HOME>/secrets/agent-board-projects.json` (owner file, outside crow.db; missing or refused
 *  means none), each accepted only if that project is still active AND its current slug and uuid match
 *  what the owner recorded. crow.db is bot-writable, so a slug is never trusted to name a project: on
 *  ANY mismatch (a rename, a freed slug reused, an archived or deleted project) the WHOLE scope is
 *  refused, with one warning per process. Read on every call, so a change takes effect at once. */
export async function agentProjectIds(cdb, actor) {
  // A CONNECTED SESSION (#95): the ONE project its grant was issued for, which the admission chain
  // re-verified (id, uuid, slug, active) before this mount ran. No list is read for it, and a record
  // with no usable project id is scoped to nothing.
  if (isGrant(actor)) {
    const id = Number(actor.projectId);
    return Number.isSafeInteger(id) && id > 0 ? [id] : [];
  }
  if (!actor || actor.kind !== "agent") return null;
  const entries = readAgentBoardProjects(resolveCrowHome());
  if (!entries.length) return [];
  try {
    const rows = (await cdb.execute({
      sql: `SELECT id, uuid, slug FROM project_spaces WHERE ${activeProjectWhere()} AND id IN (${entries.map(() => "?").join(",")})`,
      args: entries.map((e) => e.id),
    })).rows || [];
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    for (const e of entries) {
      const r = byId.get(e.id);
      if (!r || String(r.slug) !== e.slug || (r.uuid == null ? null : String(r.uuid)) !== e.uuid) {
        warnAgentBoardScope("a listed project no longer matches (renamed, replaced or not active)");
        return [];
      }
    }
    return entries.map((e) => e.id);
  } catch { return []; }
}

/** 404 unless an agent-like actor may read card `id` (a tracker item, a card outside scope, a card
 *  with no project, and a missing id all answer the same). Every other actor passes (its own guard —
 *  the bot rule, the owner's list — already decided). */
export async function assertAgentMayReadCard(tdb, cdb, actor, id) {
  if (!isAgentScoped(actor)) return;
  const row = Number.isInteger(id)
    ? (await tdb.execute({ sql: "SELECT project_id, board_id FROM tasks_items WHERE id=?", args: [id] })).rows[0]
    : null;
  const ids = await agentProjectIds(cdb, actor);
  if (!row || row.board_id != null || row.project_id == null || !(ids || []).includes(Number(row.project_id))) {
    throw fail(`not found: ${id}`, "not_found", 404);
  }
}

/** The project an agent creates a card in: required and in scope for an agent token; for a connected
 *  session an OMITTED project is its home (the grant's project), the way every other grant write
 *  treats an omitted `project_id`, and any other project is refused. */
async function agentCreateProject(cdb, actor, requested) {
  if (!isAgentScoped(actor)) return requested;
  const ids = await agentProjectIds(cdb, actor) || [];
  if (requested != null && ids.includes(Number(requested))) return Number(requested);
  if (isGrant(actor) && requested == null && ids.length === 1) return ids[0];
  throw fail(
    isGrant(actor)
      ? "a connected session can only add cards to the project its grant names"
      : "an agent can only add cards to a project the operator listed for it",
    "forbidden_project", 403,
  );
}

/**
 * Who is refused an owner-only verb, said the way the caller can act on: a bot that owns a board, a
 * trusted AI session's agent token, or a connected session's grant.
 */
function notOwnerLabel(actor) {
  if (isGrant(actor)) return "a connected session";
  if (actor && actor.kind === "agent") return "an agent";
  return "a bot";
}

/** Owner-only fields (a card's autonomy) are refused to bots, agents AND a connected session. */
export function assertNotBotOrAgent(actor, what) {
  if (isOwner(actor)) return;
  throw fail(`only the operator can ${what}; ${notOwnerLabel(actor)} can't`, "operator_only", 403);
}

/** @param verifyActor ({botId, jobId, sig}) => boolean — the gateway injects
 *  actor-sig.mjs's verifyBoardActorSig. Absent → fail closed (unattributed).
 *  @param verifyThread ({botId, threadId, gatewayType, sig}) => boolean — the
 *  board-thread verifier. A verified bot actor gets `thread: {id, gateway}`
 *  only when that signature verifies for the SAME bot id, else `thread: null`. */
export function resolveActor(extra, verifyActor, verifyThread) {
  const auth = extra?.authInfo;
  // What authenticated a non-bot caller: the client id ("local-mcp" for either STATIC token,
  // "instance:<id>" for a paired peer, the OAuth client's own id, `grant:<id>` for a connected
  // session) and, for a path-scoped static token, its scope. card-service.js writes these into a
  // card's create row, so "who made this card" survives the round trip.
  const clientId = typeof auth?.clientId === "string" && auth.clientId.trim() !== "" ? auth.clientId.trim() : null;
  const tokenScope = auth?.extra?.tokenScope == null ? null : String(auth.extra.tokenScope);
  // A CONNECTED SESSION (#95, design §5): the grant door's caller is its own kind, decided from the
  // token scope the ADMISSION CHAIN set — before any other branch and before any actor header. It
  // is deliberately independent of `clientId`: the chain records the session owner as `grant:<id>`
  // (so one MCP session id can never be shared with another grant), not as `local-mcp`. The grant's
  // project and doors were verified by that chain and are never widened here.
  if (tokenScope === "session-grant") {
    const grantId = typeof auth.extra.grantId === "string" ? auth.extra.grantId : null;
    const projectId = Number(auth.extra.projectId);
    return {
      kind: "grant",
      id: grantId,
      projectId: Number.isSafeInteger(projectId) && projectId > 0 ? projectId : null,
      label: typeof auth.extra.label === "string" ? auth.extra.label : null,
      jobId: null,
      clientId,
      tokenScope,
    };
  }
  const tokenAuthed = auth?.clientId === "local-mcp";
  if (tokenAuthed) {
    const headers = extra?.requestInfo?.headers || {};
    // The agent board token: a trusted AI session, never a bot and never the owner. Decided from the
    // token's own scope BEFORE any actor header is read, so a bot (or session) header presented with
    // it is ignored. The X-Crow-Agent label is attribution only and grants nothing.
    if (auth?.extra?.tokenScope === "agent") {
      return { kind: "agent", id: agentLabel(headerValue(headers, "x-crow-agent")), jobId: null };
    }
    // A CONNECTED SESSION (#95, design §5) was already answered ABOVE, from the token scope alone;
    // no default branch below can catch it, and no header can move it.
    const kind = headerValue(headers, "x-crow-actor-kind");
    if (kind === "bot") {
      const id = headerValue(headers, "x-crow-actor-id");
      const jobId = headerValue(headers, "x-crow-job-id");
      const sig = headerValue(headers, "x-crow-actor-sig");
      let ok = false;
      try { ok = typeof verifyActor === "function" && !!id && !!sig && verifyActor({ botId: id, jobId, sig }) === true; } catch { ok = false; }
      if (!ok) return { ...UNATTRIBUTED_BOT };
      let thread = null;
      const tid = headerValue(headers, "x-crow-actor-thread");
      const gw = headerValue(headers, "x-crow-actor-gateway");
      const tsig = headerValue(headers, "x-crow-actor-thread-sig");
      if (tid && tid.trim() && tsig && typeof verifyThread === "function") {
        try {
          if (verifyThread({ botId: id, threadId: tid, gatewayType: gw, sig: tsig }) === true) {
            thread = { id: tid.trim(), gateway: gw == null || gw.trim() === "" ? null : gw.trim() };
          }
        } catch { thread = null; }
      }
      return { kind: "bot", id: id.trim(), jobId: jobId == null || jobId.trim() === "" ? null : jobId.trim(), thread };
    }
    if (auth?.extra?.tokenScope === "board") return { ...UNATTRIBUTED_BOT };
  }
  return { kind: "session", id: null, jobId: null, clientId, tokenScope };
}
// Module-level alias: createBoardMcpServer shadows the name with a closure
// that binds its injected verifier.
const resolveActorWith = resolveActor;

// ---- bot board scope: writes (2026-10-29), reads (2026-10-30) ----
//
// A bot changes only cards on its own project's board, or cards assigned to it
// (a card given to it from another project). It never approves a plan or
// decides a result: those are the operator's (gated autonomy would mean
// nothing if the bot could approve its own work). Tracker items (board_id set)
// keep their earlier rules. An unattributed bot (no verified signature) has no
// project and no assignments, so it can only create unassigned-project cards.
//
// READS follow the SAME rule: a card on another project's board that is not
// assigned to the bot does not exist for it — a single-card read answers
// exactly like a missing id, and a listing omits it — so another project's
// cards never leak into a bot's context.

/**
 * Card writes from a bot come from its Perch chat or a job, never from a channel turn
 * (the operator's ruling, 2026-11-02): on mail, Discord and Crow messages the bot reads text from anyone,
 * so those turns read their project's cards but change none. The thread is the signed one
 * (resolveActor), so a turn can't claim Perch. Tracker items keep their own rules.
 */
export function assertBotCardWriteChannel(actor) {
  if (!actor || actor.kind !== "bot") return;
  if (actor.jobId) return;
  if (actor.thread && actor.thread.gateway === "perch") return;
  throw fail("on this channel a bot can read its project's cards but not change them; ask in its Perch chat or give it a card", "channel_read_only", 403);
}

/** The linked project of a bot (pi_bot_defs.project_id), or null. */
export async function botProjectOf(cdb, botId) {
  if (!cdb || !botId) return null;
  // AUTHORITY: this project id decides which cards a bot may read and change, and a contained bot
  // can write its own row, so only a definition whose keyed MAC verifies is used. A refused row
  // answers null — the bot sees at most what an unassigned bot sees, never another project's cards.
  const verified = await readVerifiedBotDef(cdb, botId);
  if (!verified.ok) {
    // No row at all is not tampering: it is the caller's own not-found path (an id that was never
    // created, or a deleted bot). Only a row that EXISTS and fails verification earns the line.
    if (verified.reason !== "unknown-bot") botDefRefusalAlarm(botId, verified.reason);
    return null;
  }
  return verified.row.project_id != null ? Number(verified.row.project_id) : null;
}

/** Whether a bot actor may READ `row` (a tasks_items row, or null for an id
 *  that does not exist). PURE — the write scope's rule, reused. Non-bot actors
 *  and tracker items always pass; a missing row passes so the caller's own 404
 *  answers unchanged. */
export function botMayReadCard(row, actor, botProject) {
  if (!actor || actor.kind !== "bot") return true;
  // Crow's voice reads every board (read only): it hands work to the right project's bots
  // (the operator's ruling, 2026-11-02). Its writes keep the bot rules (it has no project of its own).
  if (isVoiceBotId(actor.id)) return true;
  if (!row || row.board_id != null) return true;
  if (actor.id && row.assigned_bot === actor.id) return true;
  return actor.id != null && botProject != null && row.project_id != null && Number(row.project_id) === botProject;
}

/** Throws the tool's own not_found 404 unless a bot actor may read card `id`,
 *  so a hidden card answers exactly like a card that does not exist. */
export async function assertBotMayReadCard(tdb, cdb, actor, id) {
  if (!actor || actor.kind !== "bot" || !Number.isInteger(id)) return;
  const row = (await tdb.execute({ sql: "SELECT project_id, assigned_bot, board_id FROM tasks_items WHERE id=?", args: [id] })).rows[0];
  if (!row || row.board_id != null) return; // missing → the caller's 404; tracker items unchanged
  if (actor.id && row.assigned_bot === actor.id) return;
  if (botMayReadCard(row, actor, await botProjectOf(cdb, actor.id))) return;
  throw fail(`not found: ${id}`, "not_found", 404);
}

/** The card-listing restriction for a bot actor (botMayReadCard in SQL):
 *  `{empty:true}` when the request names another project (that board is an
 *  empty list, never an error), else the clause + args to AND into the query.
 *  Null for a non-bot actor, whose listing is unchanged. */
function botCardScope(f, actor, botProject) {
  if (!actor || actor.kind !== "bot") return null;
  if (isVoiceBotId(actor.id)) return null; // Crow's voice lists every board (read only)
  if (f.project_id != null && (botProject == null || Number(f.project_id) !== botProject)) return { empty: true };
  if (actor.id == null) return { clauses: ["1=0"], args: [] }; // unattributed: no project, no cards
  if (botProject == null) return { clauses: ["assigned_bot = ?"], args: [String(actor.id)] };
  return { clauses: ["(project_id = ? OR assigned_bot = ?)"], args: [botProject, String(actor.id)] };
}

/** Throws 403 unless a bot actor may change card `id`. Non-bot actors pass. */
export async function assertBotMayWriteCard(tdb, cdb, actor, id) {
  if (!actor || actor.kind !== "bot" || !Number.isInteger(id)) return;
  const row = (await tdb.execute({ sql: "SELECT project_id, assigned_bot, board_id FROM tasks_items WHERE id=?", args: [id] })).rows[0];
  if (!row || row.board_id != null) return; // missing → the caller's 404; tracker items unchanged
  const pid = await botProjectOf(cdb, actor.id);
  // Hidden reads like missing: a card the bot may not read answers 404, as on the read tools.
  if (!botMayReadCard(row, actor, pid)) throw fail(`not found: ${id}`, "not_found", 404);
  assertBotCardWriteChannel(actor);
  if (actor.id && row.assigned_bot === actor.id) return;
  if (pid != null && row.project_id != null && Number(row.project_id) === pid) return;
  throw fail("a bot can only change cards on its own project's board, or cards assigned to it", "forbidden_project", 403);
}

/**
 * Throws 403 unless a bot actor may put a card under parent `parentId`. A
 * child inherits its parent's project, so the parent must be on the bot's own
 * project: a card merely assigned to the bot from another project is not
 * enough (that would let the bot add or move cards into that project).
 */
export async function assertBotMayParentUnder(tdb, cdb, actor, parentId) {
  if (!actor || actor.kind !== "bot" || !Number.isInteger(parentId)) return;
  const row = (await tdb.execute({ sql: "SELECT project_id, board_id FROM tasks_items WHERE id=?", args: [parentId] })).rows[0];
  if (!row || row.board_id != null) return; // missing → createCard/updateCard's own 400
  const pid = await botProjectOf(cdb, actor.id);
  if (pid != null && row.project_id != null && Number(row.project_id) === pid) return;
  throw fail("a bot can only put cards under a card on its own project's board", "forbidden_project", 403);
}

/** The project a bot may create a card in: its own (filled in when omitted). */
export async function botCreateProject(cdb, actor, requested) {
  if (!actor || actor.kind !== "bot") return requested;
  assertBotCardWriteChannel(actor);
  const pid = await botProjectOf(cdb, actor.id);
  if (requested == null) return pid == null ? undefined : pid;
  if (pid != null && Number(requested) === pid) return pid;
  throw fail("a bot can only add cards to its own project's board", "forbidden_project", 403);
}

/**
 * Every owner-only board verb asks THIS: is the caller the operator?
 *
 * POSITIVE since #95 R3: `isOwner(actor)` decides, so a kind this module has never heard of is
 * REFUSED rather than quietly promoted. A bot (signed or unattributed), an agent token and a
 * connected session's `grant` all answer false, so none of them can approve a plan, decide a
 * result, set a card's autonomy or read the operator's briefings. The name is kept because every
 * call site and the reviewed actor-kind sweep know it.
 */
export function assertNotBot(actor, what) {
  if (isOwner(actor)) return;
  throw fail(`only the operator can ${what}; ${notOwnerLabel(actor)} can't`, "operator_only", 403);
}

// ---- card/item dispatch (D-T1.8) ----

async function probeKind(tdb, id) {
  if (!Number.isInteger(id)) return null;
  const row = (await tdb.execute({ sql: "SELECT board_id FROM tasks_items WHERE id=?", args: [id] })).rows[0];
  if (!row) return null;
  return row.board_id == null ? "card" : "item";
}

async function dispatchUpdate(tdb, id, fields, actor) {
  const kind = await probeKind(tdb, id);
  if (kind === "card") return updateCard(tdb, id, fields, actor);
  if (kind === "item") return updateItem(tdb, id, fields, actor);
  throw fail(`not found: ${id}`, "not_found", 404);
}

async function dispatchMove(tdb, cdb, id, status, actor) {
  const kind = await probeKind(tdb, id);
  if (kind === "card") { await moveCard(tdb, cdb, id, status, actor); return { id, status }; }
  if (kind === "item") { await moveItem(tdb, id, status, actor); return { id, status }; }
  throw fail(`not found: ${id}`, "not_found", 404);
}

async function dispatchArchive(tdb, cdb, id, actor) {
  const kind = await probeKind(tdb, id);
  if (kind === "card") { await archiveCard(tdb, cdb, id, actor); return { id, archived: true }; }
  if (kind === "item") { await archiveItem(tdb, id, actor); return { id, archived: true }; }
  throw fail(`not found: ${id}`, "not_found", 404);
}

async function dispatchUnarchive(tdb, id, actor) {
  const kind = await probeKind(tdb, id);
  if (kind === "card") { await unarchiveCard(tdb, id, actor); return { id, archived: false }; }
  if (kind === "item") { await unarchiveItem(tdb, id, actor); return { id, archived: false }; }
  throw fail(`not found: ${id}`, "not_found", 404);
}

// ---- board_dispatch_card (queue item 22) ----

/** The interactive engine, asynchronously and lazily. give-service's dispatch
 *  core calls this only once its own checks pass (engine ready, the bot has a
 *  Perch channel), so a refused dispatch never mints the process singleton —
 *  same accessor and same reason as the voice hand-off's own defaultEngine. */
async function defaultEngine() {
  const { getInteractiveEngine } = await import("../perch-interactive.js");
  return getInteractiveEngine();
}

/**
 * Who may dispatch a card through MCP: the OWNER only, and on this mount there
 * is exactly one credential that is the owner's alone — the operator's full
 * local token. localTokenAuthMiddleware synthesizes `clientId: 'local-mcp'`
 * for it, and marks every PATH-SCOPED token with `auth.extra.tokenScope`.
 *
 * Refused, each with its own reason:
 *  - the BOARD token (tokenScope 'board'): it is minted into every bot's
 *    .mcp.json, so it is not the operator's own; a bot holding it must not be
 *    able to dispatch work to itself or to another bot;
 *  - a paired peer (`clientId: 'instance:<id>'`) or an OAuth client: signed in,
 *    but not the local owner — a peer may not make this box start a bot;
 *  - any OTHER scoped token (a phone/artifacts/secrets one could never
 *    authenticate on this mount, but the rule is the rule: only the full
 *    token is the operator's);
 *  - any caller whose resolved actor is a BOT — a signed bot actor, or bot
 *    headers resolveActor already downgraded to an unattributed bot (fail
 *    closed: an unsigned claim proves nothing).
 * A caller that fails any of these gets 403 owner_only and NOTHING is written.
 */
export function assertOwnerDispatchCaller(extra, actor) {
  const auth = extra?.authInfo;
  const scope = auth?.extra?.tokenScope;
  if (scope === "board") {
    throw fail("the board token cannot dispatch cards: it is shared with every bot — use the operator's own token", "owner_only", 403);
  }
  if (!auth || auth.clientId !== "local-mcp" || scope != null) {
    throw fail("only the operator can dispatch a card to a bot", "owner_only", 403);
  }
  if (!isOwner(actor)) {
    throw fail("a bot cannot dispatch a card through this tool; ask the operator", "owner_only", 403);
  }
}

/**
 * Who created this card? A card has no created_by column — the board's
 * provenance table is its only creator record, so the creator is the FIRST
 * `create` row in board_mutations (card-service.js's recordMutation writes
 * exactly one, from the actor that called createCard/createItem). Four
 * verdicts, because "not the owner" and "nobody can tell" deserve different
 * answers:
 *
 *  - "owner" — actor_kind 'human': the owner acting through the dashboard (its
 *    create route, Give, Artifacts' "Create a board card", Crow's voice). A
 *    DECISION FOLLOW-UP card, a card made by ACCEPTING a bot's offer, and a
 *    VOICE hand-off card are all the owner's too: give-service's
 *    createTaskForBot writes each of them as DASHBOARD_ACTOR, and every one of
 *    them needed an owner action (an answer, a tap on Accept, a spoken yes) to
 *    exist at all.
 *    …or actor_kind 'session' with NO actor id AND the caller record
 *    card-service.js now attaches to a create row ({caller: {client_id,
 *    token_scope}}): exactly `local-mcp` with no scope — the operator's full
 *    local token, the only credential on the board mount that is the owner's.
 *    A peer (client_id `instance:<id>`), an OAuth client (its own client id) and
 *    the bots' shared board token (local-mcp WITH scope "board") are refused,
 *    which is the point: "session" alone used to mean "the owner" only because
 *    no other caller could be told apart.
 *  - "not_owner" — a bot made it (signed or unattributed), or the row records
 *    another caller, or an id-carrying session row (an expiry sweep, a peer's
 *    History restore) that is not the owner. Refused.
 *  - "legacy" — a `session`/NULL create row with NO caller record: written
 *    before Crow recorded who made cards (or by a History restore, which
 *    deliberately writes no caller). It is ambiguous, and the rule is
 *    "owner-created only", so it FAILS CLOSED and the caller is pointed at the
 *    dashboard instead.
 *  - "unrecorded" — NO create row at all: a legacy card from before
 *    board_mutations existed, a card instance-sync applied from a paired peer, a
 *    Monday-sync item, anything inserted straight into the store. Refused.
 *
 * Fails closed on an unreadable store ("unrecorded"). Note Artifacts' own
 * needs_link gate (board/artifact-card.js cardMadeByOwner) is deliberately
 * STRICTER — 'human' only — because it is about a bot's card-bound write, not
 * dispatch.
 *
 * @returns {Promise<"owner"|"not_owner"|"legacy"|"unrecorded">}
 */
export async function cardCreatorVerdict(tdb, cardId) {
  if (!Number.isInteger(cardId)) return "unrecorded";
  try {
    const r = (await tdb.execute({
      sql: "SELECT actor_kind, actor_id, detail_json FROM board_mutations WHERE item_id=? AND verb='create' ORDER BY id LIMIT 1",
      args: [cardId],
    })).rows[0];
    if (!r) return "unrecorded";
    if (r.actor_kind === "human") return "owner";
    if (r.actor_kind !== "session" || r.actor_id != null) return "not_owner";
    const caller = callerOfMutation(r.detail_json);
    if (caller === null) return "legacy";
    return caller.clientId === "local-mcp" && caller.tokenScope === null ? "owner" : "not_owner";
  } catch {
    return "unrecorded";
  }
}

/** The `caller` card-service.js writes into a create row's detail, or null when
 *  the row carries none (every writer before this, and every non-token one now).
 *  Anything malformed is null: an unreadable provenance record proves nothing. */
function callerOfMutation(detailJson) {
  try {
    const d = JSON.parse(detailJson == null || detailJson === "" ? "{}" : String(detailJson));
    const c = d && typeof d === "object" && d.caller && typeof d.caller === "object" ? d.caller : null;
    if (!c) return null;
    const clientId = typeof c.client_id === "string" && c.client_id.trim() !== "" ? c.client_id.trim() : null;
    if (clientId === null) return null;
    return { clientId, tokenScope: c.token_scope == null ? null : String(c.token_scope) };
  } catch {
    return null;
  }
}

/** The boolean form of cardCreatorVerdict: did the owner create this card? */
export async function cardCreatedByOperator(tdb, cardId) {
  return (await cardCreatorVerdict(tdb, cardId)) === "owner";
}

// ---- reads / listings ----

async function listBoardsImpl(tdb, cdb, includeArchived, { onlyProject, onlyProjects } = {}) {
  const archivedClause = includeArchived ? "" : " AND archived_at IS NULL";
  const boards = [];
  let projects = [];
  try {
    projects = (await cdb.execute({
      sql: `SELECT id, name, slug FROM project_spaces WHERE ${activeProjectWhere()} ORDER BY id`,
      args: [],
    })).rows || [];
  } catch { projects = []; }
  for (const p of projects) {
    // A bot sees only its own project's board (another project's name and counts are not its).
    if (onlyProject !== undefined && Number(p.id) !== onlyProject) continue;
    if (onlyProjects && !onlyProjects.includes(Number(p.id))) continue;
    const def = await resolveBoardDef(tdb, { projectId: p.id });
    const counts = (await tdb.execute({
      sql: `SELECT status, COUNT(*) AS n FROM tasks_items WHERE board_id IS NULL AND project_id=?${archivedClause} GROUP BY status`,
      args: [p.id],
    })).rows || [];
    boards.push({
      kind: "project", project_id: Number(p.id), name: p.name, slug: p.slug,
      display_name: def.display_name, status_values: def.status_values,
      terminal_values: def.terminal_values, builtin: def.builtin,
      counts: Object.fromEntries(counts.map((r) => [r.status, Number(r.n)])),
    });
  }
  if (onlyProjects) return boards; // an agent token sees project cards only, never a tracker board
  const slugDefs = (await tdb.execute({
    sql: "SELECT id, slug, display_name, status_values, terminal_values FROM board_defs WHERE slug IS NOT NULL ORDER BY slug",
    args: [],
  })).rows || [];
  for (const d of slugDefs) {
    const counts = (await tdb.execute({
      sql: `SELECT status, COUNT(*) AS n FROM tasks_items WHERE board_id=?${archivedClause} GROUP BY status`,
      args: [d.id],
    })).rows || [];
    boards.push({
      kind: "tracker", board_id: Number(d.id), slug: d.slug, display_name: d.display_name,
      status_values: JSON.parse(d.status_values), terminal_values: JSON.parse(d.terminal_values),
      counts: Object.fromEntries(counts.map((r) => [r.status, Number(r.n)])),
    });
  }
  return boards;
}

async function listItemsImpl(tdb, f, actor = null, botProject = null, agentProjects = null) {
  const clauses = [];
  const args = [];
  let boardId = null;
  if (agentProjects) {
    // An agent lists project cards in its scope only: no tracker boards, and a project outside the
    // scope lists nothing. Filtered in SQL so a limit or filter never applies to a wider set first.
    if (f.slug || f.board_id != null) return { count: 0, items: [] };
    if (f.project_id != null && !agentProjects.includes(Number(f.project_id))) return { count: 0, items: [] };
    if (!agentProjects.length) return { count: 0, items: [] };
    clauses.push(`project_id IN (${agentProjects.map(() => "?").join(",")})`); args.push(...agentProjects);
  }
  if (f.slug) {
    const row = (await tdb.execute({ sql: "SELECT id FROM board_defs WHERE slug=?", args: [f.slug] })).rows[0];
    if (!row) throw fail(`tracker not found: ${f.slug}`, "not_found", 404);
    boardId = Number(row.id);
  } else if (f.board_id != null) {
    boardId = Number(f.board_id);
  }
  if (boardId != null) {
    clauses.push("board_id = ?"); args.push(boardId);
  } else {
    clauses.push("board_id IS NULL");
    if (f.project_id != null) { clauses.push("project_id = ?"); args.push(Number(f.project_id)); }
    // A bot lists only cards it may read — filtered here, in SQL, so a
    // limit/filter can never be applied to a wider set first.
    const scope = botCardScope(f, actor, botProject);
    if (scope && scope.empty) return { count: 0, items: [] };
    if (scope) { clauses.push(...scope.clauses); args.push(...scope.args); }
  }
  if (f.status) { clauses.push("status = ?"); args.push(String(f.status)); }
  if (f.tag) { clauses.push("tags LIKE ?"); args.push(`%${String(f.tag)}%`); }
  if (f.search) {
    clauses.push("(title LIKE ? OR description LIKE ?)");
    const s = `%${String(f.search)}%`; args.push(s, s);
  }
  if (!f.include_archived) clauses.push("archived_at IS NULL");
  const limit = Number.isInteger(f.limit) && f.limit > 0 ? Math.min(f.limit, 500) : 200;
  const rows = (await tdb.execute({
    sql: `SELECT * FROM tasks_items WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ${limit}`,
    args,
  })).rows || [];
  return { count: rows.length, items: rows };
}

async function getItemFullImpl(tdb, id) {
  let row = await getCard(tdb, id);
  let kind = "card";
  if (!row) { row = await getItem(tdb, id); kind = "item"; }
  if (!row) throw fail(`not found: ${id}`, "not_found", 404);
  const plan = await getCurrentPlan(tdb, id);
  const results = await listResults(tdb, id);
  const mutations = (await tdb.execute({
    sql: "SELECT * FROM board_mutations WHERE item_id=? ORDER BY id DESC LIMIT 10",
    args: [id],
  })).rows || [];
  return { kind, item: row, plan, results, mutations };
}

// Tracker-item creation is card-service.js's createItem (Track 1 Task 9) —
// this file no longer carries its own copy. bot-board-api.js's POST
// /tracker-item route converges onto the SAME function, so both callers now
// record a 'create' mutation identically (the old dashboard route did not).

async function briefingSnapshotImpl(tdb) {
  const statusRows = (await tdb.execute({
    sql: "SELECT status, COUNT(*) AS n FROM tasks_items WHERE board_id IS NULL AND archived_at IS NULL GROUP BY status",
    args: [],
  })).rows || [];
  const dueSoon = (await tdb.execute({
    sql: "SELECT COUNT(*) AS n FROM tasks_items WHERE board_id IS NULL AND archived_at IS NULL AND due_date IS NOT NULL AND due_date <= date('now', '+7 days')",
    args: [],
  })).rows[0] || { n: 0 };
  let awaiting = { n: 0 };
  try {
    awaiting = (await tdb.execute({
      sql: "SELECT COUNT(*) AS n FROM board_results WHERE status='recorded'",
      args: [],
    })).rows[0] || { n: 0 };
  } catch { /* board_results absent on a pre-0004 store — snapshot degrades */ }
  return {
    by_status: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
    due_within_7_days: Number(dueSoon.n),
    awaiting_review: Number(awaiting.n),
  };
}

export function createBoardMcpServer(options = {}) {
  const tdb = options.tdb || createDbClient(TASKS_DB);
  const cdb = options.cdb || createDbClient();
  // Queue item 22: board_dispatch_card's engine getter. The gateway injects
  // nothing (the default lazily resolves the process singleton, only once a
  // dispatch can actually run); a test injects a fake so no pi child spawns.
  const getEngine = typeof options.getEngine === "function" ? options.getEngine : defaultEngine;
  // S5: every handler resolves its actor through the injected verifier.
  const verifyActor = options.verifyActor;
  const verifyThread = options.verifyThread;
  const resolveActor = (extra) => resolveActorWith(extra, verifyActor, verifyThread);
  // Every board_* verb below runs through registerTool, so it also runs inside
  // the write context its verified actor implies. Aliased to `tool` to keep the
  // verbs reading as before.
  const tool = (srv, name, description, schema, fn) => registerTool(srv, name, description, schema, fn, resolveActor);

  const server = new McpServer(
    { name: "crow-board", version: "0.1.0" },
    options.instructions ? { instructions: options.instructions } : undefined,
  );

  tool(server, "board_list_boards",
    "List all boards (the project cards board(s) plus every slug/tracker board) with per-status item counts.",
    { include_archived: z.boolean().optional().describe("Include archived items in the counts") },
    async ({ include_archived }, extra) => {
      const actor = resolveActor(extra);
      const onlyProject = actor.kind === "bot" && !isVoiceBotId(actor.id) ? ((await botProjectOf(cdb, actor.id)) ?? -1) : undefined;
      const onlyProjects = (await agentProjectIds(cdb, actor)) || undefined;
      return { boards: await listBoardsImpl(tdb, cdb, !!include_archived, { onlyProject, onlyProjects }) };
    });

  tool(server, "board_list_items",
    "List cards or tracker items with optional filters. Pass board_id or slug to list a tracker board's items; otherwise lists the project cards board (optionally scoped by project_id). Excludes archived items unless include_archived is true.",
    {
      project_id: z.number().int().optional(),
      board_id: z.number().int().optional(),
      slug: z.string().optional(),
      status: z.string().optional(),
      tag: z.string().optional(),
      search: z.string().optional(),
      include_archived: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    },
    async (args, extra) => {
      const actor = resolveActor(extra);
      const botProject = actor.kind === "bot" ? await botProjectOf(cdb, actor.id) : null;
      return listItemsImpl(tdb, args || {}, actor, botProject, await agentProjectIds(cdb, actor));
    });

  tool(server, "board_get_item",
    "Get one card or tracker item by id, including its current plan head, latest results (with plan version + superseded flag), and the last 10 mutations.",
    { id: z.number().int() },
    async ({ id }, extra) => {
      const actor = resolveActor(extra);
      await assertBotMayReadCard(tdb, cdb, actor, id);
      await assertAgentMayReadCard(tdb, cdb, actor, id);
      return getItemFullImpl(tdb, id);
    });

  tool(server, "board_create_item",
    "Create a card (default) or a tracker item (pass board_id or slug). parent_id creates a subtask that inherits the parent card's project.",
    {
      title: z.string().min(1),
      description: z.string().optional(),
      status: z.string().optional(),
      priority: z.number().int().optional(),
      due_date: z.string().optional(),
      phase: z.string().optional(),
      owner: z.string().optional(),
      tags: z.string().optional(),
      project_id: z.number().int().optional(),
      parent_id: z.number().int().optional(),
      autonomy: z.enum(["gated", "auto"]).optional(),
      board_id: z.number().int().optional(),
      slug: z.string().optional(),
      bot_id: z.string().optional(),
      assigned_bot: z.string().max(100).optional().describe("Cards only: assign the new card to an enabled bot"),
      action_needed: z.string().optional(),
      data: jsonObject().optional().describe("Tracker item fields as an object of JSON values (merged into the item's data)"),
    },
    async (fields, extra) => {
      assertNoHomeLocation(fields);
      const actor = resolveActor(extra);
      const isTracker = fields.board_id != null || !!fields.slug;
      if (isAgentScoped(actor)) {
        if (isTracker) throw fail("an agent can work on project cards only, not tracker items", "forbidden_project", 403);
        // Handing work (and its text) to a bot is the operator's call, as for a bot.
        if (fields.assigned_bot != null && fields.assigned_bot !== "") throw fail("only the operator can assign a card to a bot; an agent can't", "operator_only", 403);
      }
      if (fields.assigned_bot != null && fields.assigned_bot !== "") {
        if (isTracker) throw fail("assigned_bot applies to cards only, not tracker items", "bad_field", 400);
        // A bot assigns a new card to itself only: handing work (and its text) to another bot
        // is the operator's call.
        if (actor.kind === "bot" && fields.assigned_bot !== actor.id) throw fail("a bot can assign a card only to itself", "forbidden_assign", 403);
        await assertAssignableBot(cdb, fields.assigned_bot);
      }
      if (isTracker) {
        let boardId = fields.board_id != null ? Number(fields.board_id) : null;
        if (boardId == null) {
          const def = await resolveSlugBoardDef(tdb, fields.slug);
          if (!def) throw fail(`tracker not found: ${fields.slug}`, "not_found", 404);
          boardId = def.id;
        }
        return createItem(tdb, boardId, fields, actor);
      }
      if (fields.autonomy != null) assertNotBotOrAgent(actor, "set a card's autonomy");
      assertBotCardWriteChannel(actor);
      if (isAgentScoped(actor)) {
        // A subtask inherits its parent's project, so the parent must be in scope; otherwise the
        // named project must be.
        if (fields.parent_id != null) await assertAgentMayReadCard(tdb, cdb, actor, Number(fields.parent_id));
        else fields = { ...fields, project_id: await agentCreateProject(cdb, actor, fields.project_id) };
      } else if (fields.parent_id != null) await assertBotMayParentUnder(tdb, cdb, actor, Number(fields.parent_id));
      else fields = { ...fields, project_id: await botCreateProject(cdb, actor, fields.project_id) };
      // A bot's (or agent's, or connected session's) card never falls back to "the instance's only
      // project": a scoped caller with no project creates an unassigned card, never another's.
      return createCard(tdb, fields, actor, { soleProjectFallback: !actor || (actor.kind !== "bot" && !isAgentScoped(actor)) });
    });

  tool(server, "board_update_item",
    "Edit fields on a card or tracker item (dispatches by id across both kinds).",
    {
      id: z.number().int(),
      title: z.string().optional(),
      description: z.string().optional(),
      due_date: z.string().optional(),
      phase: z.string().optional(),
      owner: z.string().optional(),
      tags: z.string().optional(),
      priority: z.number().int().optional(),
      autonomy: z.enum(["gated", "auto"]).optional(),
      parent_id: z.number().int().nullable().optional(),
      action_needed: z.string().optional(),
      next_followup_date: z.string().optional(),
      processing_lease: z.string().nullable().optional(),
      processing_lease_status: z.string().nullable().optional(),
      data: jsonObject().optional().describe("Tracker item fields as an object of JSON values (merged into the item's data)"),
    },
    async ({ id, ...fields }, extra) => {
      assertNoHomeLocation(fields);
      const actor = resolveActor(extra);
      await assertBotMayWriteCard(tdb, cdb, actor, id);
      await assertAgentMayReadCard(tdb, cdb, actor, id);
      // Title, description, action_needed and tags (the report-pickup tag decides whether the text is
      // quoted as untrusted) feed the dispatch brief of the bot a card is assigned
      // to, so an agent may not change them there (moving or archiving such a card is fine).
      if (isAgentScoped(actor) && (fields.title !== undefined || fields.description !== undefined || fields.action_needed !== undefined || fields.tags !== undefined)) {
        const row = (await tdb.execute({ sql: "SELECT assigned_bot FROM tasks_items WHERE id=?", args: [id] })).rows[0];
        if (row && row.assigned_bot) throw fail("an agent can't change the text of a card assigned to a bot", "agent_refused", 403);
      }
      // A bot can't raise its own card to auto (that would let it close its
      // own work unapproved), and re-parenting re-inherits the new parent's
      // project, so the new parent must be writable too.
      if (fields.autonomy != null) assertNotBotOrAgent(actor, "change a card's autonomy");
      if (fields.parent_id != null) await assertBotMayParentUnder(tdb, cdb, actor, Number(fields.parent_id));
      if (fields.parent_id != null) await assertAgentMayReadCard(tdb, cdb, actor, Number(fields.parent_id));
      return dispatchUpdate(tdb, id, fields, actor);
    });

  tool(server, "board_move_item",
    "Move a card or tracker item to a new status (def-validated; stamps completed_at on terminal transitions).",
    { id: z.number().int(), status: z.string() },
    async ({ id, status }, extra) => { const actor = resolveActor(extra); await assertBotMayWriteCard(tdb, cdb, actor, id); await assertAgentMayReadCard(tdb, cdb, actor, id); return dispatchMove(tdb, cdb, id, status, actor); });

  tool(server, "board_archive_item",
    "Archive a card or tracker item (present-but-hidden; refuses a locked card).",
    { id: z.number().int() },
    async ({ id }, extra) => { const actor = resolveActor(extra); await assertBotMayWriteCard(tdb, cdb, actor, id); await assertAgentMayReadCard(tdb, cdb, actor, id); return dispatchArchive(tdb, cdb, id, actor); });

  tool(server, "board_unarchive_item",
    "Unarchive a previously archived card or tracker item.",
    { id: z.number().int() },
    async ({ id }, extra) => { const actor = resolveActor(extra); await assertBotMayWriteCard(tdb, cdb, actor, id); await assertAgentMayReadCard(tdb, cdb, actor, id); return dispatchUnarchive(tdb, id, actor); });

  // Track 1 review fix wave (Finding 2): plans are a CARD concept (D-T1.4) —
  // plan-service itself trusts item_id blindly (no existence/kind check), so
  // a tracker-item id or an outright-missing id used to sail through to a
  // confusing plan-service 404 (save/approve) or a silently-empty result
  // (get). getCard(tdb, item_id) is the SAME 404-style guard dispatchUpdate
  // et al. use above — it returns null for both a nonexistent id and a
  // tracker-item id (getCard filters board_id IS NULL), so one check covers
  // both cases the finding calls out.
  tool(server, "board_get_plan",
    "Get an item's current plan (latest approved, else latest draft) plus every version.",
    { item_id: z.number().int() },
    async ({ item_id }, extra) => {
      // A card the bot may not read is answered as a missing one, before any
      // plan row is looked at.
      const actor = resolveActor(extra);
      await assertBotMayReadCard(tdb, cdb, actor, item_id);
      await assertAgentMayReadCard(tdb, cdb, actor, item_id);
      if (!(await getCard(tdb, item_id))) throw fail(`not found: ${item_id}`, "not_found", 404);
      return { current: await getCurrentPlan(tdb, item_id), versions: await listPlans(tdb, item_id) };
    });

  tool(server, "board_save_plan",
    "Save a new plan draft version for an item.",
    { item_id: z.number().int(), body_md: z.string().min(1) },
    async ({ item_id, body_md }, extra) => {
      const actor = resolveActor(extra);
      await assertBotMayWriteCard(tdb, cdb, actor, item_id);
      if (!(await getCard(tdb, item_id))) throw fail(`not found: ${item_id}`, "not_found", 404);
      return savePlan(tdb, item_id, body_md, actor);
    });

  tool(server, "board_approve_plan",
    "Approve a draft plan version (supersedes the item's previously-approved version).",
    { item_id: z.number().int(), version: z.number().int(), via: z.enum(["chat", "dashboard"]).optional() },
    async ({ item_id, version, via }, extra) => {
      if (!(await getCard(tdb, item_id))) throw fail(`not found: ${item_id}`, "not_found", 404);
      const actor = resolveActor(extra);
      assertNotBot(actor, "approve a plan");
      return approvePlan(tdb, item_id, version, actor, via || "chat");
    });

  tool(server, "board_report_result",
    "Report an explicit outcome for an item (success/failure/partial) — the bot's terminal-state signal, never inferred from a process exit. 409s on a terminal-status or archived item.",
    {
      item_id: z.number().int(),
      outcome: z.enum(["success", "failure", "partial"]),
      summary_md: z.string().optional(),
      plan_id: z.number().int().optional(),
    },
    async ({ item_id, outcome, summary_md, plan_id }, extra) => {
      assertNoHomeLocation({ summary_md });
      const actor = resolveActor(extra);
      await assertBotMayWriteCard(tdb, cdb, actor, item_id);
      return reportResult(tdb, cdb, item_id, { outcome, summaryMd: summary_md, planId: plan_id }, actor);
    });

  tool(server, "board_decide_result",
    "Approve or reject a recorded result. Never moves the card.",
    {
      item_id: z.number().int(),
      result_id: z.number().int(),
      decision: z.enum(["approved", "rejected"]),
      via: z.enum(["chat", "dashboard"]).optional(),
    },
    async ({ item_id, result_id, decision, via }, extra) => {
      const actor = resolveActor(extra);
      assertNotBot(actor, "approve or reject a result");
      return decideResult(tdb, item_id, result_id, decision, actor, via || "chat");
    });

  // Decision cards (C1 service). Validation is authoritative in
  // validateDecision — the zod shape below only describes the wire format.
  const decisionOption = z.object({
    label: z.string(),
    consequence: z.string(),
    recommended: z.boolean().optional(),
    value: z.string().optional(),
    snooze_days: z.number().int().optional(),
    then: z.object({
      create_card: z.object({
        title: z.string(),
        description: z.string().optional(),
        owner: z.string().optional(),
        assign_bot: z.string().optional(),
      }).strict().optional(),
    }).strict().optional(),
  }).strict();

  tool(server, "board_ask_decision",
    "Ask the operator a decision as a card with 2-4 options (exactly one recommended, listed first, each with a consequence). Never pushes; call board_notify_decisions once at the end of a batch. A card with the same fingerprint already open (or snoozed after a decided option) returns that card with deduped:true; a 6th open card in a batch is refused (429 batch_full). Caps: question <=300 chars, option label <=120, consequence <=240, fingerprint <=200, batch <=100, snooze_days an integer 0-90, expires an ISO date (default today+7), at most 5 open cards per batch. Answers come only from the dashboard; no tool answers a decision.",
    {
      project_id: z.number().int().optional(),
      title: z.string().optional(),
      tags: z.string().optional(),
      decision: z.object({
        question: z.string(),
        context_md: z.string().optional(),
        fingerprint: z.string(),
        batch: z.string(),
        expires: z.string().optional(),
        options: z.array(decisionOption),
      }),
    },
    async ({ project_id, title, tags, decision }, extra) => {
      // Redesign P5: the chat a decision came from is the signed Perch thread
      // (Task 5.1's actor.thread), never a tool argument, so a bot cannot
      // put its question in a chat it is not in.
      const actor = resolveActor(extra);
      const source = actor.thread && actor.thread.gateway === "perch" ? { thread_id: actor.thread.id } : undefined;
      if (isAgentScoped(actor)) {
        // The follow-up card an option creates may name a bot; handing work to a bot is the operator's call.
        for (const o of decision?.options || []) {
          if (o && o.then && o.then.create_card && o.then.create_card.assign_bot) {
            throw fail("only the operator can assign a card to a bot; an agent can't", "operator_only", 403);
          }
        }
      }
      const projectId = isAgentScoped(actor) ? await agentCreateProject(cdb, actor, project_id) : await botCreateProject(cdb, actor, project_id);
      return askDecision(tdb, cdb, { projectId, title, tags, decision, source }, actor);
    });

  tool(server, "board_notify_decisions",
    "Send the one grouped push for a batch's open decision cards. Pushes at most once per batch (once any card in it was notified, later calls push nothing, and cards added later show on the board only), so repeated calls are harmless; call it once at the end of the batch. Batches are per caller: the name you pass is looked up in your own namespace, so you can only notify cards you asked; at most 3 pushes per caller per UTC day (429 push_limit).",
    { batch: z.string().min(1) },
    async ({ batch }, extra) => {
      // notifications.js fails open on every downstream sender; cdb (crow.db)
      // holds the shared notifications table (same import as result-service).
      const { createNotification } = await import("../shared/notifications.js");
      const actor = resolveActor(extra);
      assertBotCardWriteChannel(actor);
      return notifyBatch(tdb, cdb, batch, { createNotification, actor });
    });

  tool(server, "board_store_briefing",
    "Persist a briefing snapshot. UNIQUE on briefing_date — re-runs for the same day overwrite the prior content.",
    { briefing_date: z.string(), content: z.string().min(1).max(100000) },
    async ({ briefing_date, content }, extra) => {
      assertNotBot(resolveActor(extra), "store the operator's briefings");
      await tdb.execute({
        sql: `INSERT INTO tasks_briefings (briefing_date, content) VALUES (?, ?)
              ON CONFLICT(briefing_date) DO UPDATE SET content = excluded.content, created_at = datetime('now')`,
        args: [briefing_date, content],
      });
      const row = (await tdb.execute({
        sql: "SELECT id, briefing_date, content, created_at FROM tasks_briefings WHERE briefing_date = ?",
        args: [briefing_date],
      })).rows[0];
      return row;
    });

  tool(server, "board_list_briefings",
    "List stored briefings newest-first (id, briefing_date, created_at, and a content preview).",
    { limit: z.number().int().min(1).max(365).optional() },
    async ({ limit }, extra) => {
      assertNotBot(resolveActor(extra), "read the operator's briefings");
      const rows = (await tdb.execute({
        sql: `SELECT id, briefing_date, substr(content, 1, 200) AS preview, created_at
              FROM tasks_briefings ORDER BY briefing_date DESC LIMIT ?`,
        args: [limit || 30],
      })).rows || [];
      return { count: rows.length, items: rows.map((r) => ({ ...r, id: Number(r.id) })) };
    });

  tool(server, "board_get_briefing",
    "Fetch one stored briefing by briefing_date, or the most recent one when briefing_date is omitted.",
    { briefing_date: z.string().optional() },
    async ({ briefing_date }, extra) => {
      assertNotBot(resolveActor(extra), "read the operator's briefings");
      const row = (await tdb.execute(
        briefing_date
          ? { sql: "SELECT id, briefing_date, content, created_at FROM tasks_briefings WHERE briefing_date = ?", args: [briefing_date] }
          : { sql: "SELECT id, briefing_date, content, created_at FROM tasks_briefings ORDER BY briefing_date DESC LIMIT 1", args: [] },
      )).rows[0];
      if (!row) throw fail("briefing not found", "not_found", 404);
      return { ...row, id: Number(row.id) };
    });

  tool(server, "board_briefing_snapshot",
    "Compute a summary of current board state without storing it: card counts by status, due-within-7-days count, and awaiting-review results count.",
    {},
    (_args, extra) => {
      // Instance-wide counts across every project: the operator's, like the briefings.
      assertNotBot(resolveActor(extra), "read the instance's briefing snapshot");
      return briefingSnapshotImpl(tdb);
    });

  // Redesign P5: a card OFFER, never a card. Only a bot's own signed Perch thread can offer
  // (Task 5.1's actor.thread); the offer names the bot's own board project and waits in the chat
  // for the operator's one tap (POST /dashboard/perch-api/offers/:id/decide makes the card).
  tool(server, "board_offer_card",
    "Offer the operator a card for your own board, shown in this Perch chat with an Accept button. Creates no card: the operator's tap makes it (you hear about it on your next turn). Works only in a Perch chat, and only when you have a board. The same title offered again while it is still waiting returns that offer (duplicate:true); at most 3 offers wait per chat.",
    { title: z.string().min(1).max(500).describe("The card's title, 1-500 characters") },
    async ({ title }, extra) => {
      const actor = resolveActor(extra);
      if (actor.kind !== "bot" || !actor.id || !actor.thread || actor.thread.gateway !== "perch") {
        throw fail("Offers work only in a Perch chat", "not_perch", 403);
      }
      let r;
      try {
        r = await offerCard(cdb, { botId: actor.id, threadId: actor.thread.id, title });
      } catch (e) {
        if (e && e.code === "no_board") throw fail("This bot has no board to put a card on", "no_board", 409);
        if (e && e.code === "not_migrated") throw fail("Card offers are not available until the store is migrated", "not_migrated", 503);
        throw e;
      }
      const p = (await cdb.execute({ sql: "SELECT name FROM project_spaces WHERE id=?", args: [r.projectId] })).rows[0];
      return { offered: true, offer_id: r.offerId, project: { id: r.projectId, name: p ? String(p.name) : null }, duplicate: r.duplicate };
    });

  // Queue item 22 (operator decision 2026-11-18): the owner may DISPATCH a card
  // to a bot from MCP — put it on the bot's board and start the bot on it. The
  // give itself is give-service's giveCard, the SAME function the dashboard's
  // POST /cards/:id/give runs (start:true), so the two cannot gate differently;
  // no new grant or permission type is introduced: the right to dispatch is the
  // owner's own token plus having created the card.
  tool(server, "board_dispatch_card",
    "Dispatch a card to a bot: put it on the bot's board and start the bot on it right away. Only for a card YOU created — a card made by a bot, by a paired peer or an OAuth client, or a synced item (no creator record) is refused, as is an archived, locked or finished card; so is a card from before Crow recorded who made cards (give that one from the dashboard instead). Only the operator's own token may call this: never a bot, never the shared board token, never a peer, never another mount's scoped token. The started turn is NOT the owner's: the bot works the card as it would for a non-owner request, so it cannot act with owner-only rights in that turn. The bot must exist, be enabled and have a board (400 bot_unavailable, 409 no_board). The card keeps its gated autonomy, so the bot's result still waits for your approval. Giving a card already assigned to that same bot is harmless (nothing is written twice); a card something is already working is 409 locked. An answer of started:false with a code means the card was given but the bot could not be started (engine_required, perch_not_attached, interactive_capacity, ...) — the card stays on its board.",
    {
      card_id: z.number().int().describe("The id of a card you created (not a tracker item)"),
      bot_id: z.string().min(1).max(100).describe("The bot to put the card on and start"),
      note: z.string().optional().describe("Optional first-turn text for the bot (the card's brief is already carried)"),
    },
    async ({ card_id, bot_id, note }, extra) => {
      assertOwnerDispatchCaller(extra, resolveActor(extra));
      // Card eligibility first, so a missing/archived card answers 404/409 rather
      // than a policy refusal. giveCard re-reads the same row (one indexed read)
      // and owns every check after this one.
      await loadDispatchableCard(tdb, card_id);
      const creator = await cardCreatorVerdict(tdb, card_id);
      // Fail closed on an ambiguous row: a create row written before the caller
      // was recorded proves nothing, so dispatch is refused and the owner is sent
      // to the dashboard (where their own session IS the proof).
      if (creator === "legacy") {
        throw fail("this card was created before Crow recorded who made cards, so there is no proof you created it — give it from the dashboard instead", "not_owner_card", 403);
      }
      if (creator !== "owner") {
        throw fail("only cards you created can be dispatched from MCP", "not_owner_card", 403);
      }
      let engP = null;
      const getEng = () => (engP ??= getEngine());
      const out = await giveCard({ db: cdb, tdb }, {
        botId: bot_id,
        cardId: card_id,
        start: true,
        // Same turn-message cap the dashboard's give routes apply (a turn prompt
        // does not get the 1mb body limit).
        note: note == null ? "" : String(note).slice(0, 32_000),
        // NOT the owner's turn. A bearer token proves which CREDENTIAL called, not
        // that a person is at the keyboard: the dashboard hands "owner" only to a
        // local PASSWORD session (isLocalPasswordSessionOn), and gives every other
        // caller — a self-origin request, an SSO session, a peer — "other". A
        // token on this host must not yield a STRONGER turn principal than that,
        // so the bot works the card as it would for a non-owner request and cannot
        // act with owner-only rights in that turn (no project service blocks, no
        // owner-only controls).
        principal: "other",
        source: "board-mcp",
        getEng,
      });
      return { ...out, bot_id: String(bot_id) };
    });

  return server;
}
