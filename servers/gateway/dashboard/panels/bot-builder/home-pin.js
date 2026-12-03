/**
 * The OWNER's side of the bot home-project pin (F1 §3.3, PR2 T11).
 *
 * `home_project_uuid` is the uuid the OWNER vouched for, and the sync door files the bot's rows under
 * it on every peer. So an owner save may NOT simply read `project_spaces.uuid` and seal it: that
 * column is bot-writable (crow.db is bound read-write into every contained bot), and a bot that swaps
 * its own project's uuid for the owner's main project's uuid would have its rows filed under the
 * owner's project the moment the owner saved anything at all.
 *
 * `applyHomePin` therefore applies EXACTLY the boot converter's rule, through the ONE shared function
 * (`decideHomePinCandidate`, servers/shared/bot-home-pin.js), so the two can never drift apart:
 *
 *   - KEEP AN EXISTING PIN. A definition that already carries a pin and whose `project_id` did not
 *     change keeps it exactly as it is, and `project_spaces.uuid` is not even read.
 *   - A NEW pin (a new bot, a changed `project_id`) is written only when the peer lookup succeeded and
 *     every peer answered "unknown", or when there are no peer entries at all. An archived project, a
 *     uuid that is not a project uuid, and a uuid another definition pins for a DIFFERENT project
 *     never auto-pin. In those cases NO pin is written: any stale one is removed (the project moved)
 *     and the question is recorded in the host state file so the Fix-it card asks the owner, exactly
 *     as a converter pass records it. The save itself always succeeds.
 *   - A path that must never stall on a peer lookup (the "Turn on a board" and "Move a bot here"
 *     handlers) passes `defer: true`: the pin is cleared and the converter's next pass decides, or the
 *     card asks.
 *
 * `homePinNoticeCode(note)` is the ENUM the save redirect carries in `&pin=` (`pinned` | `pending`),
 * and `homePinConfirmation(note, lang)` turns a note into the one line the Bot Builder panel shows:
 * the project and the uuid that was pinned, any peer's name for it, or (when no pin was written) the
 * note that the home project is waiting for the owner on the card. The panel composes that line from
 * its OWN rows and the enum — a query string is never rendered (a crafted link could otherwise put
 * its own sentence in Crow's status notice).
 *
 * This module never decides authority on its own: the rule is the shared one, and every value lands in
 * the page through `escapeHtml` (the panel's notice).
 */
import {
  HOME_PROJECT_UUID_KEY, decideHomePinCandidate, homePinOf, isArchivedProject, isProjectUuid,
  pinnedUuidsOf, readHomePinState, writeHomePinState,
} from "../../../../shared/bot-home-pin.js";
import { verifyBotRows } from "../../../../shared/bot-def-store.js";
import { loadPeerCreds } from "../../../../shared/peer-credentials.js";
import { lookupProjectsAcrossPeers } from "../../../peer-project-lookup-client.js";
import { syncBotHomePinCards } from "../../../fix-it/detectors/bot-home-pin.js";
import { fill, t } from "../../shared/i18n.js";

/** A `project_id` as a number, or null (a posted form gives strings, a column gives numbers). */
const idOf = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** One project row, or null (never throws: a save must not fail on a display read). */
async function projectRow(db, projectId) {
  const id = idOf(projectId);
  if (id === null) return null;
  try {
    const { rows } = await db.execute({
      sql: "SELECT id, uuid, name, status, archived_at FROM project_spaces WHERE id=?",
      args: [id],
    });
    return rows?.[0] || null;
  } catch {
    return null;
  }
}

/** The instance names of paired peers, for display only (`crow_instances.name`; escaped at render). */
async function peerDisplayNames(db) {
  const names = new Map();
  try {
    const { rows } = await db.execute({ sql: "SELECT id, name FROM crow_instances", args: [] });
    for (const row of rows || []) names.set(String(row.id), typeof row.name === "string" ? row.name : "");
  } catch { /* display only */ }
  return names;
}

/**
 * Every uuid another definition already pins, with the project it pins it for. Only VERIFIED rows
 * count (the converter's own rule), and the caller's own row is left out.
 */
async function otherPins(db, botId) {
  try {
    const { rows } = await db.execute({
      sql: "SELECT * FROM pi_bot_defs WHERE bot_id<>?", args: [String(botId || "")],
    });
    const verdicts = await verifyBotRows(db, rows || []);
    return pinnedUuidsOf(verdicts.filter((v) => v.ok).map((v) => v.row));
  } catch {
    return new Map();
  }
}

/** The peer set: ONLY `secrets/peer-tokens.json`, never `crow_instances` (a bot could flip those). */
function peerSet() {
  try {
    const store = loadPeerCreds();
    return store && typeof store === "object" && !Array.isArray(store) ? Object.keys(store) : [];
  } catch {
    return [];
  }
}

/**
 * ONE uuid's peer answer, shaped exactly like the converter's per-uuid answer. A lookup that cannot
 * run leaves `allAnswered` false and no answer, so the shared rule decides nothing (fail closed).
 */
async function peerAnswerFor(uuid, lookup) {
  const peerIds = peerSet();
  if (!peerIds.length) return { peerIds, answer: null, allAnswered: true };
  const ask = typeof lookup === "function" ? lookup : (uuids) => lookupProjectsAcrossPeers(uuids);
  try {
    const res = await ask([uuid]);
    const unreachable = Array.isArray(res?.unreachable) ? res.unreachable.map(String) : [];
    const allAnswered = res?.everyPeerAnswered !== false && unreachable.length === 0;
    const result = Array.isArray(res?.results)
      ? res.results.find((r) => r && String(r.uuid ?? "").trim().toLowerCase() === uuid)
      : null;
    if (!result) return { peerIds, answer: null, allAnswered: false };
    const peersAnswered = Array.isArray(result.peers) ? result.peers : [];
    return {
      peerIds,
      allAnswered,
      answer: {
        knownPeers: peersAnswered.filter((p) => p && p.known === true).map((p) => ({
          peer_id: String(p.peer_id),
          name: typeof p.name === "string" ? p.name : null,
          archived: p.archived === true,
        })),
        unreachable,
      },
    };
  } catch {
    return { peerIds, answer: null, allAnswered: false };
  }
}

/**
 * Record (or clear) this bot's pending review entry in the host state file, the way a converter pass
 * does, and reconcile the card. Best effort: a save never fails on the review file, and a lost entry
 * only re-opens the question on the next pass.
 *
 * @returns {Promise<boolean>} did the state move (so a card was reconciled)
 */
async function recordReview(db, botId, entry) {
  if (!botId) return false;
  const state = readHomePinState();
  const key = String(botId);
  const had = Object.prototype.hasOwnProperty.call(state.review, key);
  if (entry) state.review[key] = entry;
  else if (had) delete state.review[key];
  else return false;
  if (!writeHomePinState(state)) return false;
  try { await syncBotHomePinCards(db); } catch { /* a card is not a save blocker */ }
  return true;
}

/**
 * Decide the home-project pin for the definition the owner is saving, and write it into `def` (the
 * save handlers already build the definition they write). Mutates `def` in place.
 *
 * @param {object} db crow.db client
 * @param {object} def the definition being saved
 * @param {number|string|null} projectId the project it will belong to
 * @param {object} [opts]
 * @param {string} [opts.botId] whose pin this is (the review entry and the card are keyed by it)
 * @param {number|string|null} [opts.previousProjectId] the row's project BEFORE this save
 * @param {string} [opts.displayName] the bot's name (the card's title)
 * @param {Function} [opts.lookup] the peer lookup (the test seam; T10's client by default)
 * @param {boolean} [opts.defer] clear the pin and let the converter decide (no lookup at all)
 * @param {number} [opts.now] ms epoch (tests)
 * @returns {Promise<{bot_id: string, uuid: string|null, project_id: number|null, project_name: string,
 *   action: "none"|"no-project"|"kept"|"kept-none"|"deferred"|"pin"|"review"|"wait"|"skip",
 *   reason: string, review: object|null, peers: object[], names_match: boolean}>}
 */
export async function applyHomePin(db, def, projectId, {
  botId = "", previousProjectId = null, displayName = "", lookup, defer = false, now = Date.now(),
} = {}) {
  const wanted = idOf(projectId);
  const previous = idOf(previousProjectId);
  const out = {
    bot_id: String(botId || ""),
    uuid: null,
    project_id: wanted,
    project_name: "",
    action: "none",
    reason: "",
    review: null,
    peers: [],
    names_match: false,
  };
  if (!def || typeof def !== "object" || Array.isArray(def)) return out;

  // No project at all: no pin to keep, and nothing the door could check.
  if (wanted === null) {
    delete def[HOME_PROJECT_UUID_KEY];
    out.action = "no-project";
    if (botId) await recordReview(db, botId, null);
    return out;
  }

  // ─── KEEP AN EXISTING PIN: the project did not move, so `project_spaces.uuid` is never read ───
  if (previous === wanted) {
    const kept = homePinOf(def);
    if (!kept) delete def[HOME_PROJECT_UUID_KEY];
    out.uuid = kept;
    out.action = kept ? "kept" : "kept-none";
    return out;
  }

  // ─── A NEW PIN IS NEEDED: the project changed (or this is a new bot) ───
  delete def[HOME_PROJECT_UUID_KEY]; // never leave a pin naming the previous project
  if (defer) {
    // A move and "Turn on a board" must not stall on a lookup: the converter's next pass decides.
    out.action = "deferred";
    if (botId) await recordReview(db, botId, null); // the old question named the old project
    return out;
  }

  const project = await projectRow(db, wanted);
  const uuid = isProjectUuid(project?.uuid) ? String(project.uuid).trim().toLowerCase() : "";
  // The peer set is asked ONLY when the candidate could otherwise be pinned at all.
  let claimed = [];
  let said = { peerIds: [], answer: null, allAnswered: true };
  if (project && uuid && !isArchivedProject(project)) {
    const pins = await otherPins(db, botId);
    claimed = (pins.get(uuid) || []).filter((pin) => pin.bot_id !== String(botId || "")
      && pin.project_id !== wanted);
    if (!claimed.length) said = await peerAnswerFor(uuid, lookup);
  }
  const decision = decideHomePinCandidate({
    projectId: wanted,
    project,
    claimed,
    displayName,
    peerIds: said.peerIds,
    answer: said.answer,
    allAnswered: said.allAnswered,
    unreachableSince: said.peerIds.length ? readHomePinState().unreachable_since : {},
    peerNames: said.answer ? await peerDisplayNames(db) : null,
    now,
  });

  out.action = decision.action;
  out.reason = decision.reason;
  out.project_name = decision.project_name;
  if (decision.action === "pin") {
    def[HOME_PROJECT_UUID_KEY] = decision.uuid;
    out.uuid = decision.uuid;
  }
  out.review = decision.review;
  if (decision.review) {
    out.peers = decision.review.peers;
    out.names_match = decision.review.names_match;
  }
  // The recorded question (or its removal) is the card's source, exactly as in a converter pass.
  if (botId) await recordReview(db, botId, decision.review || null);
  return out;
}

/**
 * Drop a question recorded for a bot that never came to exist (a create whose INSERT then failed):
 * the state entry goes and its card resolves, so nothing asks the owner about a bot that is not there.
 */
export async function discardHomePinQuestion(db, botId) {
  return recordReview(db, botId, null);
}

/**
 * The ENUM the save confirmation carries in `&pin=`: `"pinned"`, `"pending"`, or null when the save
 * has nothing to say.
 *
 * WHY AN ENUM AND NOT THE LINE ITSELF. The confirmation used to travel as its own text in the query
 * string (project name, uuid, a peer's name for it), and the panel rendered that text. A query string
 * is attacker-controlled, so a crafted link could put any sentence in Crow's own status notice. The
 * panel therefore gets a fixed notice KEY (`bot-builder.js` `pinNoticeHtml`) and composes the detail
 * from this instance's own rows.
 * @param {object} note `applyHomePin`'s answer
 * @returns {"pinned"|"pending"|null}
 */
export function homePinNoticeCode(note) {
  if (homePinOf({ [HOME_PROJECT_UUID_KEY]: note?.uuid })) return "pinned";
  if (note?.action === "review" || note?.action === "wait") return "pending";
  return null;
}

/**
 * The save confirmation's line, in the dashboard's language, or null when the save has nothing to say.
 * It names the project and the uuid that was pinned, plus (when a peer answered) what that peer calls
 * the uuid; when NO pin was written for a project change, it says the home project is waiting for the
 * owner on the card.
 *
 * The PANEL composes this from its own rows (`pinNoticeHtml` in `panels/bot-builder.js`), never from
 * a value that came in a query string.
 *
 * @param {object} note `applyHomePin`'s answer (or the panel's `{uuid, project_name}` /
 *   `{action: "review", project_name}`)
 * @param {string} [lang]
 */
export function homePinConfirmation(note, lang = "en") {
  const language = lang === "es" ? "es" : "en";
  const uuid = homePinOf({ [HOME_PROJECT_UUID_KEY]: note?.uuid });
  if (!uuid) {
    if (note?.action !== "review" && note?.action !== "wait") return null;
    return fill(t("botbuilder.homePinPending", language), {
      project: String(note.project_name || "").slice(0, 120),
    });
  }
  const parts = [fill(t("botbuilder.homePinSaved", language), {
    project: String(note.project_name || "").slice(0, 120),
    uuid,
  })];
  for (const peer of Array.isArray(note.peers) ? note.peers : []) {
    if (!peer.known || typeof peer.name !== "string") continue;
    parts.push(fill(t("botHomePin.peerLine", language), {
      peer: String(peer.peer_name || peer.peer_id || "").slice(0, 80),
      name: peer.name.slice(0, 120),
    }));
  }
  return parts.join(" ");
}