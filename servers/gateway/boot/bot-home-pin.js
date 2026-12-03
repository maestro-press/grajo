/**
 * The bot home-project pin converter (F1 §3.3, PR2 T11): give every VERIFIED, ENABLED bot whose
 * definition has no `home_project_uuid` a pin, or send it to the owner.
 *
 * The pin is the uuid the sync door (T12) puts on the wire (`project_uuid`), so it must be a value
 * that was not chosen by anything that can write crow.db. `project_spaces.uuid` IS bot-writable, so
 * the candidate is only pinned when the paired peers — which hold an independent copy of what a
 * uuid means — leave it unclaimed:
 *
 *   - AUTO-PIN only when EVERY peer in `<CROW_HOME>/secrets/peer-tokens.json` answered and NONE knows
 *     the uuid, or when there are no peer entries at all (with no peer credentials the drain has
 *     nothing it can deliver to). A swapped uuid that no peer knows files into nothing on the peers
 *     (`mapInboundMemoryProject` lands it unfiled, and a context entry is dropped), so an auto-pin
 *     cannot steer a bot's rows into a real project anywhere.
 *   - OWNER REVIEW the moment any peer knows the uuid, with that peer's name for it. NAME AGREEMENT
 *     DOES NOT AUTO-PIN: the local name is bot-writable too, so a full relabel (uuids AND names
 *     swapped) would make the names agree. The card pre-ticks the match and nothing more.
 *   - A peer UNREACHABLE FOR 7 DAYS also goes to review ("could not ask"), and a bad signature
 *     counts as unreachable, never as "unknown" (T10's client already answers that way; this module
 *     only reads `unreachable`).
 *
 * The peer set is ONLY that store's entries, never `crow_instances` or its `trusted` flag, which a
 * bot could flip to hide the one peer that knows the uuid (N2).
 *
 * WHO WRITES THE PIN. Every pin goes through `writeBotDef` (`servers/shared/bot-def-store.js`) with
 * the three `expect*` values of the row this pass VERIFIED, so the write lands only on that row and
 * signals a real save in the generation counter. An UNVERIFIED definition is skipped: nothing reads
 * its content, nothing is written for it, and no card claims it can be pinned (the owner's way back
 * is `scripts/cli/bot-def-reapprove.mjs`, which the store's own alarm names).
 *
 * THE CANDIDATE must be `project_spaces.uuid` for the def's `project_id`, well-formed, not archived,
 * and not already pinned by another definition with a DIFFERENT `project_id` (two bots in one
 * project legitimately share a uuid). Anything otherwise unusable goes to the owner instead of being
 * pinned quietly.
 *
 * ONE RULE, TWO CALLERS. The decision is the shared `decideHomePinCandidate`
 * (`servers/shared/bot-home-pin.js`), which the OWNER's save path
 * (`servers/gateway/dashboard/panels/bot-builder/home-pin.js`) calls too: an owner save that needs a
 * NEW pin (a new bot, a changed `project_id`) applies exactly these rules, so it can never pin a
 * uuid a peer knows. A save on an unchanged project keeps the pin it already has and reads nothing;
 * the paths that must not stall ("Turn on a board", a bot move) clear the pin and leave the decision
 * to this pass.
 *
 * RETRY. `startBotHomePinSweep` runs once shortly after listen and then hourly (unref'd), so a peer
 * that was down at boot settles without an operator action, and a bot created before its peers
 * answered gets its pin on the next pass. A pass is idempotent: a pinned bot is no longer a
 * candidate, and a review entry is rewritten (not duplicated) while it waits.
 *
 * HOST STATE. `secrets/bot-home-pin.json` (`servers/shared/bot-home-pin.js`) holds the unreachable
 * clocks and the pending review entries; it is outside crow.db on purpose. The card
 * (`servers/gateway/fix-it/detectors/bot-home-pin.js`) renders those entries and answers them with
 * "Pin" (which calls this module's `pinReviewedBot`) or the dashboard's standard "Not now".
 */
import {
  HOME_PROJECT_UUID_KEY, decideHomePin, decideHomePinCandidate, homePinOf, isArchivedProject,
  isProjectUuid, pinnedUuidsOf, emptyHomePinState, readHomePinState, writeHomePinState,
} from "../../shared/bot-home-pin.js";
import { verifyBotRows, writeBotDef } from "../../shared/bot-def-store.js";
import { loadPeerCreds } from "../../shared/peer-credentials.js";
import { lookupProjectsAcrossPeers } from "../peer-project-lookup-client.js";
import { syncBotHomePinCards } from "../fix-it/detectors/bot-home-pin.js";

/** How often a pass retries (one hour: a peer outage or a fresh bot settles without an operator). */
export const BOT_HOME_PIN_RETRY_MS = 60 * 60 * 1000;

/** The first pass, after the listeners are up and the rest of the boot has settled. */
export const BOT_HOME_PIN_FIRST_RUN_MS = 2 * 60 * 1000;

/** At most this many uuids in one lookup call (the route's own cap, `PROJECT_LOOKUP_MAX_UUIDS`). */
const LOOKUP_CHUNK = 20;

// The peer rule itself lives in `servers/shared/bot-home-pin.js` (`decideHomePin`, and
// `decideHomePinCandidate` on top of it), because the OWNER's save path applies the same rule: one
// copy, so a save and this pass can never disagree. Re-exported here for the callers of this module.
export { decideHomePin };

/** One warning per process when the host state file cannot be written (secrets/ read-only). */
let warnedStateUnwritable = false;

/** Persist the state ONLY when it moved, so an idle hourly pass writes nothing. */
function persist(nextState, state) {
  try {
    if (JSON.stringify(nextState) === JSON.stringify(state)) return true;
  } catch { /* fall through and write */ }
  const ok = writeHomePinState(nextState);
  if (!ok && !warnedStateUnwritable) {
    warnedStateUnwritable = true;
    console.warn(
      "[bot-home-pin] secrets/ is not writable, so the pin review state could not be saved; the pins themselves "
      + "are unaffected, but the review card and the 7-day peer clock will not move until it is",
    );
  }
  return ok;
}

/**
 * Run one pass.
 *
 * @param {object} opts
 * @param {object} opts.db crow.db client
 * @param {number} [opts.now] ms epoch (tests)
 * @param {Function} [opts.lookup] the T10 client (injected in tests; never dialled by these tests)
 * @param {object} [opts.peers] the peer credential store (defaults to `secrets/peer-tokens.json`)
 * @param {object} [opts.logger] `{log, warn}`
 * @returns {Promise<{pinned: string[], reviewBots: Array<{bot_id: string, reason: string}>,
 *   waiting: string[], skipped: string[]}>}
 */
export async function runBotHomePinPass({ db, now = Date.now(), lookup, peers, logger = console } = {}) {
  const out = { pinned: [], reviewBots: [], waiting: [], skipped: [] };
  const peerStore = peers === undefined ? loadPeerCreds() : peers;
  const peerIds = peerStore && typeof peerStore === "object" && !Array.isArray(peerStore) ? Object.keys(peerStore) : [];
  const ask = typeof lookup === "function" ? lookup : (uuids) => lookupProjectsAcrossPeers(uuids);

  const state = readHomePinState();
  const nextState = emptyHomePinState();

  let rows = [];
  try {
    ({ rows } = await db.execute({ sql: "SELECT * FROM pi_bot_defs", args: [] }));
  } catch {
    return out; // no such table: nothing to pin
  }
  const verdicts = await verifyBotRows(db, rows || []);
  const verifiedRows = verdicts.filter((v) => v.ok).map((v) => v.row);

  // The projects, read ONCE: the candidate uuid is exactly what the peers are asked to judge.
  const projects = new Map();
  try {
    const { rows: projectRows } = await db.execute({
      sql: "SELECT id, uuid, name, status, archived_at FROM project_spaces", args: [],
    });
    for (const project of projectRows || []) projects.set(Number(project.id), project);
  } catch { /* no projects here: every candidate is unusable, which the loop reports */ }

  // Every uuid another definition ALREADY pins, with the project it pins it for.
  const pinned = pinnedUuidsOf(verifiedRows);

  // Who needs a decision, and what it depends on.
  const candidates = [];
  for (const verdict of verdicts) {
    const row = verdict.row;
    const botId = String(row?.bot_id ?? "");
    if (!botId) continue;
    if (!verdict.ok) {
      // An unverified definition is skipped: nothing of it is read and nothing is written for it.
      out.skipped.push(botId);
      continue;
    }
    if (Number(row.enabled) !== 1) continue;
    if (row.project_id == null || String(row.project_id) === "") continue;
    let def = null;
    try { def = JSON.parse(row.definition || "{}"); } catch { def = null; }
    if (homePinOf(def)) continue; // already pinned: never a candidate again
    candidates.push({ row, botId, def });
  }
  if (!candidates.length) {
    // Nothing to decide: still reconcile the cards (a pin set elsewhere settles its review card).
    nextState.unreachable_since = { ...state.unreachable_since };
    for (const peerId of Object.keys(nextState.unreachable_since)) if (!peerIds.includes(peerId)) delete nextState.unreachable_since[peerId];
    persist(nextState, state);
    await safeSyncCards(db, logger);
    return out;
  }

  // Unusable candidates are skipped, never pinned: a project row that is gone, or a uuid that is not a
  // project uuid, has nothing the card could confirm either.
  const prepared = [];
  for (const candidate of candidates) {
    const project = projects.get(Number(candidate.row.project_id)) || null;
    const uuid = typeof project?.uuid === "string" ? project.uuid.trim().toLowerCase() : "";
    if (!project || !isProjectUuid(uuid)) {
      // Nothing to pin and nothing the card could confirm: say so once, name the bot, write nothing.
      out.skipped.push(candidate.botId);
      (logger && typeof logger.warn === "function" ? logger.warn : console.warn)(
        `[bot-home-pin] ${candidate.botId} has no usable home project (its project_id names no project, or its uuid is not a project uuid), so it was not pinned`,
      );
      continue;
    }
    const claimed = (pinned.get(uuid) || []).filter((entry) => entry.bot_id !== candidate.botId
      && entry.project_id !== Number(candidate.row.project_id));
    prepared.push({ candidate, project, uuid, claimed });
  }

  // ONE shared decision per candidate (the owner's save path calls the same function).
  const decide = (entry, { answer = null, allAnswered = true, peerNames = null } = {}) => decideHomePinCandidate({
    projectId: entry.candidate.row.project_id,
    project: entry.project,
    claimed: entry.claimed,
    displayName: entry.candidate.row.display_name,
    peerIds,
    answer,
    allAnswered,
    unreachableSince: nextState.unreachable_since,
    peerNames,
    now,
  });
  const applyReview = (botId, decision) => {
    nextState.review[botId] = decision.review;
    out.reviewBots.push({ bot_id: botId, reason: decision.reason });
  };

  // An archived project, and a uuid another definition already pins for a different project, are
  // decided WITHOUT a peer lookup: a peer answer could not change either.
  const decidable = [];
  for (const entry of prepared) {
    if (isArchivedProject(entry.project) || entry.claimed.length) {
      applyReview(entry.candidate.botId, decide(entry));
      continue;
    }
    decidable.push(entry);
  }

  // The peer answers, one call per 20 uuids. No peers at all is an auto-pin (nothing can be delivered).
  const answers = new Map(); // uuid -> { knownPeers: [{peer_id, name, archived}], unreachable: [peer_id] }
  let allAnswered = true;
  if (peerIds.length) {
    const uuids = [...new Set(decidable.map((entry) => entry.uuid))];
    const lookupFailed = [];
    try {
      for (let i = 0; i < uuids.length; i += LOOKUP_CHUNK) {
        const answer = await ask(uuids.slice(i, i + LOOKUP_CHUNK));
        const unreachable = Array.isArray(answer?.unreachable) ? answer.unreachable.map(String) : [];
        if (answer?.everyPeerAnswered === false && unreachable.length === 0) allAnswered = false;
        if (unreachable.length) allAnswered = false;
        for (const result of Array.isArray(answer?.results) ? answer.results : []) {
          const uuid = typeof result?.uuid === "string" ? result.uuid.trim().toLowerCase() : "";
          if (!isProjectUuid(uuid)) continue;
          const peersAnswered = Array.isArray(result.peers) ? result.peers : [];
          answers.set(uuid, {
            knownPeers: peersAnswered.filter((p) => p && p.known === true).map((p) => ({
              peer_id: String(p.peer_id), name: typeof p.name === "string" ? p.name : null, archived: p.archived === true,
            })),
            unreachable,
          });
        }
      }
    } catch {
      // A lookup that could not even run decides nothing this hour; the next pass retries. The state
      // is left EXACTLY as it was (review entries included) and the cards are not touched.
      lookupFailed.push(...uuids);
      allAnswered = false;
    }
    if (lookupFailed.length) {
      out.waiting.push(...decidable.map((entry) => entry.candidate.botId));
      return out;
    }
  }

  // Peer display names (for the card only: escaped there, and never a decision input).
  const peerNames = new Map();
  try {
    const { rows: instRows } = await db.execute({ sql: "SELECT id, name FROM crow_instances", args: [] });
    for (const inst of instRows || []) peerNames.set(String(inst.id), typeof inst.name === "string" ? inst.name : "");
  } catch { /* display only */ }

  // The unreachable clocks, from THIS pass's answers (a peer that answered again is cleared).
  for (const peerId of peerIds) {
    const wasUnreachable = [...answers.values()].some((a) => a.unreachable.includes(peerId));
    if (wasUnreachable) {
      nextState.unreachable_since[peerId] = Number(state.unreachable_since[peerId]) || now;
    }
  }

  for (const entry of decidable) {
    const candidate = entry.candidate;
    // A peer answer that never named this uuid is NOT "unknown": it decides nothing (fail closed).
    if (peerIds.length && !answers.has(entry.uuid)) {
      out.waiting.push(candidate.botId);
      continue;
    }
    const resolved = answers.get(entry.uuid) || { knownPeers: [], unreachable: [] };
    const decision = decide(entry, { answer: peerIds.length ? resolved : null, allAnswered, peerNames });
    if (decision.action === "wait") {
      out.waiting.push(candidate.botId);
      continue;
    }
    if (decision.action === "review") {
      applyReview(candidate.botId, decision);
      continue;
    }
    if (decision.action === "skip") {
      out.skipped.push(candidate.botId);
      continue;
    }
    // ─── auto-pin: through the ONE writer, pinned on the row this pass verified ───
    const definition = { ...(candidate.def || {}), [HOME_PROJECT_UUID_KEY]: decision.uuid };
    let written = false;
    try {
      const r = await writeBotDef(db, {
        bot_id: candidate.botId,
        definition,
        expectDefinition: candidate.row.definition ?? null,
        expectEnabled: candidate.row.enabled,
        expectProjectId: candidate.row.project_id ?? null,
      });
      written = Number(r && r.rowsAffected) > 0;
    } catch {
      written = false; // unverified or stale: the next pass retries (or the owner re-approves)
    }
    if (written) out.pinned.push(candidate.botId);
    else out.skipped.push(candidate.botId);
  }

  persist(nextState, state);
  await safeSyncCards(db, logger);
  if (out.pinned.length || out.reviewBots.length) {
    const line = `[bot-home-pin] pinned ${out.pinned.length} bot(s), ${out.reviewBots.length} waiting for the owner, ${out.waiting.length} waiting for a peer`;
    (logger && typeof logger.log === "function" ? logger.log : console.log)(line);
  }
  return out;
}

/** Reconcile the review cards with the state file. Never throws (a card is not a boot blocker). */
async function safeSyncCards(db, logger = console) {
  try {
    await syncBotHomePinCards(db);
  } catch (err) {
    (logger && typeof logger.warn === "function" ? logger.warn : console.warn)(`[bot-home-pin] the review card could not be updated: ${err?.message || err}`);
  }
}

/**
 * Arm the hourly pass. Runs once shortly after listen, then every hour, on an unref'd timer; each
 * pass opens and closes its own crow.db client and is fully caught, so a failure can never take the
 * gateway down. `dbFactory` is the test seam.
 *
 * @param {{dbFactory?: () => object, now?: () => number, lookup?: Function}} [deps]
 */
export function startBotHomePinSweep({ dbFactory, now = () => Date.now(), lookup } = {}) {
  const factory = typeof dbFactory === "function" ? dbFactory : null;
  if (!factory) {
    // Lazy default: importing ../../db.js here would drag the whole client into the CLI paths.
    return import("../../db.js").then(({ createDbClient }) => startBotHomePinSweep({ dbFactory: createDbClient, now, lookup }));
  }
  const cycle = async () => {
    let db = null;
    try {
      db = factory();
      await runBotHomePinPass({ db, now: now(), lookup });
    } catch (err) {
      console.warn(`[bot-home-pin] pass failed: ${err?.message || err}`);
    } finally {
      try { db?.close?.(); } catch { /* closed */ }
    }
  };
  setTimeout(() => { cycle(); }, BOT_HOME_PIN_FIRST_RUN_MS).unref();
  setInterval(() => { cycle(); }, BOT_HOME_PIN_RETRY_MS).unref();
  console.log("[bot-home-pin] armed (hourly, first pass in 2 min)");
  return { cycle };
}