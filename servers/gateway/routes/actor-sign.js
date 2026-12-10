/**
 * Loopback signing relay (item 46 PR-B): how a key-less bot host gets its
 * turn's actor signatures without the key ever leaving the gateway.
 *
 * The gateway's per-boot actor key (scripts/pi-bots/actor-sig.mjs) lives only
 * in this process's memory. Its in-process bots sign directly and the
 * supervised Discord child receives the key over stdin; the separate systemd
 * hosts (pibot-bridge@, pibot-gateways@, pibot-discord@) get NO key. Before a
 * turn's MCP config is built such a host POSTs its tuple here and caches the
 * signatures (actor-sig.mjs presignActors).
 *
 *   POST /internal/actor-sign
 *   { botId, sessionId?, threadId?, gatewayType?, jobId?, kinds: [...] }
 *   → 200 { sigs: { <kind>: <hex> } }      nothing else, never the key
 *
 * Order:
 *   0. a socket the egress relay opened carries the relay mark
 *      (servers/shared/bot-doors.js), so a contained bot's request never
 *      arrives at all: the relay's own door allowlist has no /internal path,
 *      and the gateway refuses /internal on a relayed socket before routing
 *      (middleware/internal-guard.js)                                    404
 *      The caller check below refuses a relayed socket too (403), so neither
 *      layer depends on the other.
 *   1. a plain loopback request (classifyPeer via "local")           else 404
 *   2. the caller is the MAIN process of a live, installed bot host unit
 *      (bot-host-caller.js: socket inode ↔ /proc/<MainPID>/fd, cgroup,
 *      start time, Transient=no, the template's own unit file)        else 403
 *   3. a well-formed body: BOT_ID_RE bot, known kinds               else 400
 *   4. the host serves THIS instance: its /etc/crow/pibot-<i>.env names
 *      this gateway's database                                        else 403
 *   5. the bot is enabled here, and this host hosts it on the turn's
 *      gateway, judged from the same pi_bot_defs row the host reads to pick
 *      its bots (hostsTurn below)                                    else 403
 *   6. sessionId given: a live session of this bot (signed-session.js)
 *      whose thread and gateway are the request's                    else 403
 *      jobId given: a running bot_jobs row of this bot that THIS host's
 *      main process claimed (worker_pid; signed-session.js
 *      resolveRunningJob)                                             else 403
 *      a scope (v3) kind asked for ("service", SCOPE_ACTOR_KINDS): only
 *      for that job, with bot_jobs.principal = 'owner' (NULL or a missing
 *      column is not the owner), and only for one of the job's own two
 *      tuples (job-<id>/job, or board-card-<its card_id>/board); never for
 *      a job-less (s:-only) turn: Gmail, Telegram, Slack, Discord.
 *      Otherwise the WHOLE request is refused, no partial sigs       else 403
 *      no session: only a generic job's own tuple (thread "job-<id>",
 *      gateway "job"), and no session kind                       else 403/400
 *   7. this process holds the keys (the scope key too, for a scope kind;
 *      signed under the job-first scope j:<job_id>@<this host's pid>,
 *      so the signature dies if another host re-claims the job)       else 503
 * So a host can only obtain signatures for a real, live session (or a job it
 * is running) of a bot it hosts, and for exactly that session's tuple; and a
 * scope-bound signature only for an owner's job it is running.
 *
 * Reachable only from loopback, and nothing in it trusts a header: step 1 is
 * classifyPeer (servers/shared/peer-class.js), which reads the TCP socket and
 * answers "local" only for a loopback socket carrying no forwarding or
 * tailscale-* header; step 2 reads the kernel and systemd. A local process
 * gains nothing by setting a header. The caller check protects against
 * callers that cannot run code as the gateway's user (an SSRF-style fetch
 * tool, another uid, a container); it is not protection against a bot with
 * a shell, which can rewrite a host's code (see bot-host-caller.js).
 *
 * Two more layers keep a CONTAINED bot away from this route, and they are
 * independent on purpose. (a) The egress relay serves the gateway port over
 * an exact door allowlist that has no /internal path. (b) Every socket the
 * relay opens carries the relay mark, and the gateway refuses /internal on a
 * relayed socket before routing (middleware/internal-guard.js);
 * bot-host-caller.js refuses such a socket before it reads /proc. The mark is
 * set by the relay's own process, outside the sandbox: a bot cannot choose its
 * source address. So a contained bot can never be the MainPID caller above.
 * An uncontained bot is unchanged by this (it does not come through the relay;
 * its residual is the code-planting one described in bot-host-caller.js).
 * Phase 3 replaces the MainPID check with the scope handle.
 *
 * Mountable on a bare express app: every dependency is a function parameter.
 */
import { Router } from "express";
import { classifyPeer } from "../../shared/peer-class.js";
import { resolveSignedSession, sessionMatchesTuple, resolveRunningJob, jobMatchesTuple } from "../../shared/signed-session.js";
import { readVerifiedBotDef } from "../../shared/bot-def-store.js";
import { createBotHostCallerResolver } from "../bot-host-caller.js";
import { SESSION_ACTOR_KINDS, SCOPE_ACTOR_KINDS, hasActorKey, signKindForTuple } from "../../../scripts/pi-bots/actor-sig.mjs";
import { boxFilesRequested } from "../../shared/box-files-bot-flag.js";
import { BOT_ID_RE } from "../../../scripts/pi-bots/bot-workspace-env.mjs";
import { resolveDbPath } from "../../db.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export const ACTOR_SIGN_PATH = "/internal/actor-sign";
/**
 * The kinds this loopback relay will sign. "secrets" (the credential card's actor kind,
 * actor-sig.mjs signSecretsActor) is deliberately NOT among them: a Perch turn always signs
 * in-process. The Perch engine runs in the gateway, it is the ONLY thing that can give a session
 * its live "secrets" actor (a resident, awake session of that bot), and the bot's per-turn MCP
 * config is built there too. A key-less bot host has no Perch session, so it has nothing this
 * kind could honestly attest; messageFor() has no tuple for it either. Keeping the relay blind
 * to "secrets" means the credential-card door has no off-process signing path at all.
 *
 * "mail-draft" (Crow Mail plan 3, Task 8a) is not here either, and for the same reason: the
 * drafting turn is spawned in the gateway process, beside the in-memory `mdt_` token its signature
 * belongs to (drafts/turn.js), so it signs in-process with signMailDraftActor. An off-process host
 * has no such turn. Because the tuple's thread slot is just text (`<draftId>:<turnId>`), a caller
 * that names the kind anyway would otherwise get a signature over whatever thread the checks above
 * resolved — so it is refused outright below (RELAY_REFUSED_KINDS), never signed.
 *
 * "report-pickup" (Crow Recurring Reports' locked pickup turn) is refused for exactly the same
 * reason: the pickup turn is spawned in the gateway process, beside the in-memory `rpk_` token its
 * signature belongs to (reports/pickup-token.js), and signs in-process with
 * signReportPickupActor. Its thread slot is text too (`<pickupId>:<turnId>`), so an off-process caller
 * naming the kind must never get a signature over whatever thread was resolved above.
 *
 * "sharing" (the bot sharing door, /sharing-bot/mcp) IS here: a key-less bot host runs channel and
 * job turns whose bots may draft messages, and it holds no key of its own, so the relay is its only
 * way to sign the (bot, thread, gateway) the door requires. Step 6 already binds the tuple to a live
 * session (or a job) of that bot on this host.
 *
 * "reports" (the reports door, /reports/mcp) IS here for the same reason: those turns run on the
 * separate bot hosts too, they hold no key, and the door admits only a signed actor. Step 6 binds
 * the tuple to a live session (or a job) of that bot on this host, exactly as for "sharing".
 *
 * "memory" and "projects" (the core bot doors, /memory-bot/mcp and /projects-bot/mcp, design D2)
 * ARE here for the same reason again: a key-less host's channel and job turns reach the memory and
 * project tools through those doors when the bot opted in, and the doors admit only a signed actor.
 * Step 6 binds the tuple exactly as for "sharing"; the door itself also requires the verified
 * definition's opt-in, so a signature alone opens nothing.
 *
 * "storage" (the storage door, /storage-bot/mcp) IS here for the same reason once more: a key-less
 * host's turns reach the storage tools through that door, under the bot's own scoped storage key,
 * and it admits only a signed actor plus the verified definition.
 *
 * "sync" (the bot sync door, POST /sync-bot/enqueue, F1 §3.1) IS here for the same reason: the
 * memory and Ramble writes a key-less bot host's stdio children make reach a peer only through that
 * door, which admits a signed actor. Step 6 binds the tuple to a live session (or a job) of that bot
 * exactly as for "sharing", and the door itself also requires its own path-scoped token and a
 * verified, enabled, pinned definition, so a signature alone enqueues nothing.
 *
 * "addon" (the add-on broker door, /addon-bot/:id/mcp, design D3b) is NOT here: its actor is
 * signed in-process only (crow-server-catalog.mjs, in a process holding the key), so a key-less
 * bot host leaves add-ons out rather than asking this relay. Naming it is an unknown kind (400).
 *
 * "box-files" (the Box door, /box-files-bot/mcp, Box for bots phase 3) IS here, but only for a bot
 * whose VERIFIED definition carries the owner's `box_files.grant` and only while `CROW_BOT_BOX_FILES`
 * is on (`RELAY_GRANTED_KINDS`/`relayKindAllowed`): a bot that was never granted gets no signature,
 * and the door itself re-reads the same grant before it admits a call.
 */
export const ACTOR_SIGN_KINDS = Object.freeze(["bot", "board", "artifacts", "board-thread", "sharing", "reports", "memory", "projects", "storage", "sync", "box-files", ...SESSION_ACTOR_KINDS, ...SCOPE_ACTOR_KINDS]);

/**
 * Kinds the relay signs ONLY for a bot whose VERIFIED definition carries the owner's grant for them.
 *
 * "box-files" (Box for bots, phase 3) is here: the door admits a signed `box-files` actor, and a
 * key-less bot host needs the relay to sign one — but only for a bot the OWNER granted Box (and only
 * while the instance flag is on), so a bot that was never granted gets no signature to replay. The
 * door re-reads the same grant itself, so this is the second half of one rule, never the only check.
 */
export const RELAY_GRANTED_KINDS = Object.freeze(["box-files"]);

/**
 * May this relay sign `kind` for this bot? Every kind but a granted one is unaffected; a granted kind
 * needs the instance flag AND the verified definition's grant (`boxFilesRequested`).
 *
 * @param {string} kind
 * @param {object|undefined} def the bot's VERIFIED definition
 * @param {object} [env]
 */
export function relayKindAllowed(kind, def, env = process.env) {
  if (!RELAY_GRANTED_KINDS.includes(kind)) return true;
  if (kind === "box-files") return boxFilesRequested(def, env);
  return false;
}

/**
 * Kinds a caller may name that this relay must never sign, whatever tuple it presents: 403 for the
 * whole request, never a signature and never a partial answer. Listed apart from ACTOR_SIGN_KINDS so
 * the refusal is explicit rather than an "unknown kind" 400.
 */
export const RELAY_REFUSED_KINDS = Object.freeze(["mail-draft", "report-pickup"]);

const REFUSE_LOG_WINDOW_MS = 3_600_000;
const REFUSE_LOG_CAP = 64;
const refusedLogged = new Map();
/** Test seam on module state (like peer-relay.js's _resetPeerRelayLog). */
export function _resetActorSignLog() { refusedLogged.clear(); }

function noteRefused(reason, now) {
  const last = refusedLogged.get(reason);
  if (last !== undefined && now - last < REFUSE_LOG_WINDOW_MS) return;
  refusedLogged.delete(reason);
  if (refusedLogged.size >= REFUSE_LOG_CAP) refusedLogged.delete(refusedLogged.keys().next().value);
  refusedLogged.set(reason, now);
  console.warn(`[actor-sign] refused a caller: ${reason}`);
}

/** Lazily: the Telegram/Slack/... registry pibot-gateways@ hosts (gateways/index.mjs). */
let hostManagedP = null;
function hostManaged() {
  if (!hostManagedP) hostManagedP = import("../../../scripts/pi-bots/gateways/index.mjs").then((m) => m.isHostManaged).catch(() => () => false);
  return hostManagedP;
}

const JOB_GATEWAYS = new Set(["job", "board"]); // job_runner.mjs: generic jobs, and card execution through handleInbound

/**
 * Does a host of this template run this bot's turn on this gateway? The same
 * rules the hosts use to pick their bots from pi_bot_defs:
 *  - bridge   (bridge_tick_lib.mjs): a gmail gateway with an address; and the job drain
 *  - gateways (gateways/gateway_runner.mjs): a host-managed gateway type; and the job drain
 *  - discord  (discord_gateway.mjs): a discord gateway
 * Job turns are further bound to the job this host claimed (step 6).
 */
export async function hostsTurn(template, def, gatewayType) {
  const gws = def && Array.isArray(def.gateways) ? def.gateways : [];
  const has = (pred) => gws.some((g) => g && typeof g === "object" && pred(g));
  if (JOB_GATEWAYS.has(gatewayType)) return template === "bridge" || template === "gateways";
  if (template === "bridge") return gatewayType === "gmail" && has((g) => g.type === "gmail" && g.address);
  if (template === "discord") return gatewayType === "discord" && has((g) => g.type === "discord");
  if (template === "gateways") return (await hostManaged())(gatewayType) && has((g) => g.type === gatewayType);
  return false;
}

const canonical = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };

// Trimmed, like every field of the actor-sig MAC: a padded value signs and
// matches exactly as its trimmed form does (signed-session.js sessionMatchesTuple).
const str = (v) => (typeof v === "string" ? v.trim() : v == null ? undefined : typeof v === "number" ? String(v) : null);

/**
 * @param {object} o
 * @param {() => object} o.createDbClient
 * @param {object} [o.deps]
 * @param {{authenticate: (socket) => Promise<{ok:boolean, reason?:string}>}} [o.deps.resolver]
 * @param {() => number} [o.deps.now]
 */
export function actorSignRouter({ createDbClient, deps = {} } = {}) {
  if (typeof createDbClient !== "function") throw new TypeError("actorSignRouter: createDbClient is required");
  const resolver = deps.resolver || createBotHostCallerResolver();
  const now = deps.now || (() => Date.now());
  const localDbPath = deps.localDbPath || resolveDbPath();
  const router = Router();

  router.post(ACTOR_SIGN_PATH, async (req, res) => {
    const fail = (status, error) => { if (!res.headersSent) res.status(status).json({ error }); };

    // 1. Only this host's own processes, unproxied (404: the route is not there for anyone else).
    let via = null;
    try { via = classifyPeer(req).via; } catch { via = null; }
    if (via !== "local") return fail(404, "not found");

    // 2. The kernel says who connected.
    let who;
    try { who = await resolver.authenticate(req.socket); } catch { who = { ok: false, reason: "caller check failed" }; }
    if (!who || who.ok !== true) {
      noteRefused((who && who.reason) || "unknown", now());
      return fail(403, "only a bot host's main process may ask for signatures");
    }

    // 3. The request.
    const b = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null;
    if (!b) return fail(400, "a JSON object body is required");
    const botId = str(b.botId), sessionId = str(b.sessionId), threadId = str(b.threadId), gatewayType = str(b.gatewayType), jobId = str(b.jobId);
    if (typeof botId !== "string" || !BOT_ID_RE.test(botId)) return fail(400, "a valid botId is required");
    if ([sessionId, threadId, gatewayType, jobId].some((v) => v === null || (typeof v === "string" && v.length > 512))) return fail(400, "malformed tuple");
    const kinds = Array.isArray(b.kinds) ? [...new Set(b.kinds)] : null;
    if (!kinds || !kinds.length) return fail(400, "kinds must be a non-empty list of known kinds");
    // A kind this relay never signs, refused before the known-kind check: no signature exists
    // off-process for it, so the honest answer is 403 rather than "unknown kind".
    if (kinds.some((k) => RELAY_REFUSED_KINDS.includes(k))) return fail(403, "the signing relay never signs this kind");
    if (!kinds.every((k) => ACTOR_SIGN_KINDS.includes(k))) return fail(400, "kinds must be a non-empty list of known kinds");
    const wantsGranted = kinds.some((k) => RELAY_GRANTED_KINDS.includes(k));
    const wantsSession = kinds.some((k) => SESSION_ACTOR_KINDS.includes(k));
    const wantsScope = kinds.some((k) => SCOPE_ACTOR_KINDS.includes(k));
    if (sessionId !== undefined && sessionId !== "" && !/^[1-9][0-9]{0,15}$/.test(sessionId.trim())) return fail(400, "malformed sessionId");
    const hasSession = sessionId !== undefined && sessionId !== "";
    if (wantsSession && !hasSession) return fail(400, "session kinds need a sessionId");

    // 4. A host of this instance (its instance config names this database).
    if (!who.hostDbPath || canonical(who.hostDbPath) !== canonical(localDbPath)) return fail(403, "this bot host serves another instance");

    let db;
    try {
      db = createDbClient();
      // 5. A bot this host hosts, on this gateway (from the row the host itself reads).
      // AUTHORITY: `enabled`, the definition's gateways and whether this host hosts the turn all
      // come from this row, which a contained bot can write — so only a VERIFIED definition is
      // trusted (servers/shared/bot-def-store.js; a keyed MAC over the whole definition).
      const bot = await readVerifiedBotDef(db, botId);
      // A bot id with NO row is the site's plain "no such bot" answer (403, the same shape this
      // route gave before the read was verified); only a row that EXISTS and fails verification is
      // the tamper refusal. Collapsing the two would report an unverifiable definition where an
      // operator only mistyped an id.
      if (!bot.ok) return fail(403, bot.reason === "unknown-bot" ? "unknown bot" : "the bot's definition could not be verified");
      const row = bot.row;
      if (Number(row.enabled) !== 1) return fail(403, "the bot is not enabled");
      let def = null;
      try { def = row.definition ? JSON.parse(row.definition) : null; } catch { def = null; }
      // A GRANTED KIND needs the owner's grant (and the instance flag), from the VERIFIED definition:
      // the relay signs no Box signature for a bot the owner never granted.
      if (wantsGranted) {
        for (const kind of kinds) {
          if (!relayKindAllowed(kind, def, process.env)) return fail(403, `this bot is not granted ${kind}`);
        }
      }
      if (!(await hostsTurn(who.template, def, gatewayType))) return fail(403, `this bot host does not host the bot on gateway '${gatewayType ?? ""}'`);
      // A job turn (card execution, a generic job) is any bot's: only the job
      // this host claimed binds it to this host, session or not (step 6).
      if (JOB_GATEWAYS.has(gatewayType) && (jobId === undefined || jobId === "")) return fail(403, "a job turn is signed only with the job this host claimed");

      // 6. A live session (or running job) of that bot, for exactly its tuple.
      // A scope kind is only ever an owner job's (below); a job-less turn never gets one.
      if (wantsScope && (jobId === undefined || jobId === "")) return fail(403, "scope kinds are signed only for an owner's running job");
      if (jobId !== undefined && jobId !== "") {
        // Resolved without the pid first, so "not running" and "another host's" stay distinct.
        const job = await resolveRunningJob(db, { botId, jobId });
        if (!job) return fail(403, "no running job of this bot");
        if (job.workerPid !== who.pid) return fail(403, "the job was claimed by another host");
        if (wantsScope) {
          if (job.principal !== "owner") return fail(403, "scope kinds are signed only for an owner's running job");
          if (!jobMatchesTuple(job, { threadId, gatewayType })) return fail(403, "the tuple is not the job's");
        }
      }
      if (hasSession) {
        const s = await resolveSignedSession(db, { botId, sessionId });
        if (!s) return fail(403, "not a live session of this bot");
        if (!sessionMatchesTuple(s, { threadId, gatewayType })) return fail(403, "the tuple is not the session's");
      } else {
        // A generic background job: its own fixed tuple only (job_runner.mjs jobActor).
        if (jobId === undefined || jobId === "" || threadId !== `job-${jobId}` || gatewayType !== "job") return fail(403, "neither a live session nor a running job's tuple");
      }

      // 7. Sign with this process's key; the key itself never leaves.
      if (!hasActorKey()) return fail(503, "the gateway holds no actor key");
      // workerPid: a scope kind's j: scope names the claim this host holds (who.pid, checked in step 6).
      const tuple = { botId, sessionId, threadId, gatewayType, jobId, workerPid: who.pid };
      const sigs = {};
      for (const kind of kinds) {
        const sig = signKindForTuple(kind, tuple);
        // A scope kind that cannot be signed (no scope key) refuses the whole request.
        if (!sig && SCOPE_ACTOR_KINDS.includes(kind)) return fail(503, "the gateway holds no scope key");
        if (sig) sigs[kind] = sig;
      }
      return res.json({ sigs });
    } catch (err) {
      console.error(`[actor-sign] error: ${err && err.message}`);
      return fail(500, "signing relay error");
    } finally {
      if (db) { try { db.close(); } catch {} }
    }
  });
  return router;
}
