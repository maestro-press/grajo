/**
 * The bot definition's HOME-PROJECT PIN (`home_project_uuid`) and the host-side state its converter
 * keeps (F1 §3.3, PR2 T11).
 *
 * WHY THE PIN LIVES IN THE DEFINITION. Peers file a memory or a context section by `project_uuid`
 * (`mapInboundMemoryProject`), and BOTH `memories.project_uuid` and `project_spaces.uuid` are
 * bot-writable — crow.db is bound read-write into every contained bot. So the sync door (T12)
 * overwrites the wire row's `project_uuid` with a uuid the OWNER vouched for. That uuid is
 * `home_project_uuid`, a top-level key of the MAC'd definition (`servers/shared/bot-def-mac.js`), so
 * it is written only through `writeBotDef`, a paired peer cannot patch it (`PATCHABLE_FIELDS`), a
 * partial writer keeps it, and a History restore leaves it live (it is not in `BOT_DEFINITION_KEYS`).
 * A host file was considered and rejected: the definition already carries the MAC'd `project_id`,
 * and a second store would have to be kept consistent with every definition write.
 *
 * WHO WRITES IT. Only an OWNER save (the wizard at creation, the Bot Builder save when the project
 * changes, a bot move) and the boot converter (`servers/gateway/boot/bot-home-pin.js`). NEITHER of
 * them may pin `project_spaces.uuid` just because it holds it: that column is bot-writable, so a
 * contained bot could swap it for the owner's main project's uuid and the owner's next ordinary save
 * would seal the bot's value as the vouch. Both call ONE rule, `decideHomePinCandidate` below:
 *
 *   - a definition that already has a pin and a `project_id` that did not change KEEPS that pin, and
 *     `project_spaces.uuid` is not even read;
 *   - a NEW pin (a new bot, a changed project) follows exactly the converter's decision: auto-pin only
 *     when the peer lookup succeeded and every peer answered "unknown" (or there are no peer
 *     entries); an archived project, a uuid that is not well formed, or a uuid another definition
 *     pins for a DIFFERENT project never auto-pins, and goes to the owner instead.
 *
 * `pinMatchesProject(def, db)` is the DOOR's rule, kept here so the door (T12) has one helper and no
 * second copy of it: a definition whose pin disagrees with `project_spaces.uuid` of its own
 * `project_id` is refused (`mismatch`). It never throws and never guesses — an unreadable database,
 * a missing project and a missing pin all answer `{ ok: false, reason }` (fail closed).
 *
 * THE HOST STATE FILE. `<CROW_HOME>/secrets/bot-home-pin.json` (0600, atomic, outside crow.db, which
 * a contained bot can write) records two things the converter needs across runs and the review card
 * reads:
 *
 *   { "v": 1,
 *     "unreachable_since": { "<peer_id>": <ms epoch> },   // when a peer first failed to answer
 *     "review": { "<bot_id>": { uuid, project_id, project_name, reason, peers: [...], names_match, at } } }
 *
 * `unreachable_since` is what makes "unreachable for 7 days" a fact rather than a guess. The review
 * entries are what the card renders; the pin itself is NEVER here. A missing, unreadable or
 * unparsable file reads as empty (a lost clock only delays a review, and a lost review re-opens the
 * card on the next pass; neither can pin anything).
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ensureSecretsDir } from "./secrets-dir.js";
import { resolveCrowHome } from "./crow-home.js";
import { verifyBotRows, writeBotDef } from "./bot-def-store.js";

/** The definition key that holds the pin (a top-level field of the bot definition). */
export const HOME_PROJECT_UUID_KEY = "home_project_uuid";

/** The host state file, under `<CROW_HOME>/secrets/`. */
export const HOME_PIN_STATE_FILE = "bot-home-pin.json";

/** How long a peer may stay unreachable before its bot's pin goes to the owner instead. */
export const PEER_UNREACHABLE_REVIEW_MS = 7 * 24 * 60 * 60 * 1000;

/** A project uuid: 32 lowercase hex characters (`project_spaces.uuid`). */
const UUID_RE = /^[0-9a-f]{32}$/;

/** Is this exactly a project uuid? */
export function isProjectUuid(value) {
  return typeof value === "string" && UUID_RE.test(value.trim().toLowerCase());
}

/**
 * The pin a definition carries, or null. Only a well-formed uuid counts (normalised to lowercase):
 * anything else — a number, a list, a path, a uuid with a stray character — is NO pin, so the door
 * refuses the bot rather than trusting a value nothing validated.
 */
export function homePinOf(def) {
  if (!def || typeof def !== "object" || Array.isArray(def)) return null;
  const raw = def[HOME_PROJECT_UUID_KEY];
  if (typeof raw !== "string") return null;
  const uuid = raw.trim().toLowerCase();
  return UUID_RE.test(uuid) ? uuid : null;
}

/**
 * The row-shaped and definition-shaped inputs `pinMatchesProject` accepts, as one pair.
 *
 * Three shapes are accepted, because three are what callers actually hold:
 *   - `readVerifiedBotDef`'s answer (`{ def, row }`), the door's read;
 *   - a raw `pi_bot_defs` row (`{ definition, project_id }`, the definition as TEXT);
 *   - a bare definition that carries its own `project_id` (the wizard's shape).
 * Anything else is no pin and no project, which the caller refuses.
 */
function pinInputsOf(def) {
  if (!def || typeof def !== "object" || Array.isArray(def)) return { projectId: null, pin: null };
  const nested = def.def && typeof def.def === "object" && !Array.isArray(def.def) ? def.def : null;
  let parsed = null;
  if (!nested && typeof def.definition === "string" && def.definition.trim() !== "") {
    try { parsed = JSON.parse(def.definition); } catch { parsed = null; }
  }
  const rawProject = def.project_id !== undefined && def.project_id !== null && def.project_id !== ""
    ? def.project_id
    : def.row && typeof def.row === "object" ? def.row.project_id : null;
  const projectId = rawProject === null || rawProject === undefined || rawProject === "" ? null : Number(rawProject);
  return {
    projectId: Number.isFinite(projectId) ? projectId : null,
    pin: nested ? homePinOf(nested) : homePinOf(def) || homePinOf(parsed),
  };
}

/**
 * Does this definition's pin still name its own `project_id`'s current uuid? The door's rule (T12):
 * a mismatch, a missing pin, a missing project or an unreadable store is refused.
 *
 * @param {object} def the verified read's row (`{ def, project_id }`) or a definition carrying
 *   `project_id` and `home_project_uuid`
 * @param {object} db crow.db client
 * @returns {Promise<{ok: boolean, reason: "ok"|"no-pin"|"no-project"|"project-missing"|"unreadable"|"mismatch",
 *   pin: string|null, current: string|null}>}
 */
export async function pinMatchesProject(def, db) {
  const { projectId, pin } = pinInputsOf(def);
  if (!pin) return { ok: false, reason: "no-pin", pin: null, current: null };
  if (projectId === null) return { ok: false, reason: "no-project", pin, current: null };
  let current = null;
  try {
    const { rows } = await db.execute({ sql: "SELECT uuid FROM project_spaces WHERE id=?", args: [projectId] });
    const raw = rows?.[0]?.uuid;
    current = typeof raw === "string" && UUID_RE.test(raw.trim().toLowerCase()) ? raw.trim().toLowerCase() : null;
    if (!rows?.[0]) return { ok: false, reason: "project-missing", pin, current: null };
  } catch {
    return { ok: false, reason: "unreadable", pin, current: null };
  }
  if (!current) return { ok: false, reason: "project-missing", pin, current: null };
  if (current !== pin) return { ok: false, reason: "mismatch", pin, current };
  return { ok: true, reason: "ok", pin, current };
}

/**
 * A project row that is archived (the converter's rule, shared with the owner-save path so both read
 * `archived_at` and `status` the same way).
 */
export function isArchivedProject(project) {
  return project?.archived_at != null || String(project?.status || "") === "archived";
}

/**
 * Every uuid a set of `pi_bot_defs` rows already pins, with the project each row pins it FOR. Two bots
 * in one project legitimately share a uuid; a uuid another row pins for a different project is never
 * reused silently. A row whose definition does not parse pins nothing.
 *
 * @param {object[]} rows `pi_bot_defs` rows (a caller passes the VERIFIED ones)
 * @returns {Map<string, Array<{bot_id: string, project_id: number|null}>>}
 */
export function pinnedUuidsOf(rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    let def = null;
    try { def = JSON.parse(row?.definition || "{}"); } catch { def = null; }
    const uuid = homePinOf(def);
    if (!uuid) continue;
    const list = out.get(uuid) || [];
    list.push({
      bot_id: String(row?.bot_id ?? ""),
      project_id: row?.project_id == null ? null : Number(row.project_id),
    });
    out.set(uuid, list);
  }
  return out;
}

/**
 * The rule, as a pure function, so the tests (and the card's own copy) can read it without a
 * database: `{action: "pin"|"review"|"wait", reason}`.
 *
 * @param {{allAnswered: boolean, knownPeers: object[], unreachablePeers: string[],
 *   unreachableSince: object, now: number, reviewMs?: number}} input
 */
export function decideHomePin({ allAnswered, knownPeers = [], unreachablePeers = [], unreachableSince = {}, now = Date.now(), reviewMs = PEER_UNREACHABLE_REVIEW_MS }) {
  if (knownPeers.length) return { action: "review", reason: "peer-knows" };
  if (allAnswered && unreachablePeers.length === 0) return { action: "pin", reason: "unknown-everywhere" };
  const stale = unreachablePeers.filter((peerId) => {
    const since = Number(unreachableSince[peerId]);
    return Number.isFinite(since) && since > 0 && now - since >= reviewMs;
  });
  if (stale.length) return { action: "review", reason: "peer-unreachable" };
  return { action: "wait", reason: "peer-unreachable" };
}

/**
 * ONE bot's home-pin decision — the ONLY place the rule lives, called by the converter AND by the
 * owner's save path (`servers/gateway/dashboard/panels/bot-builder/home-pin.js`), so the two can never
 * drift apart.
 *
 * The order is the security order:
 *   1. no project / a uuid that is not a project uuid → `skip` (nothing to pin, and nothing the card
 *      could confirm);
 *   2. an ARCHIVED project → `review`;
 *   3. a uuid another definition pins for a different project → `review`;
 *   4. the peer answer (the caller passes the answer for THIS uuid, or none): a peer that KNOWS it →
 *      `review`; a peer that could not be asked → `wait`, or `review` once the clock is 7 days old;
 *      every peer answered unknown (or there are no peer entries) → `pin`.
 *
 * `review` carries the exact host-state entry (`servers/shared/bot-home-pin.js`'s `review[bot_id]`),
 * so the converter and the save path record the same thing and the card renders the same words.
 *
 * @param {object} input
 * @param {number|null} [input.projectId] the definition's/row's `project_id`
 * @param {object|null} [input.project] its `project_spaces` row (`uuid`, `name`, `status`, `archived_at`)
 * @param {Array<{bot_id: string, project_id: number|null}>} [input.claimed] who else pins this uuid
 * @param {string} [input.displayName] the bot's display name (the card's title)
 * @param {string[]} [input.peerIds] the peer set (`secrets/peer-tokens.json` entries)
 * @param {{knownPeers: object[], unreachable: string[]}|null} [input.answer] this uuid's peer answer
 * @param {boolean} [input.allAnswered] did every peer in the set answer at all
 * @param {object} [input.unreachableSince] the host-state clocks
 * @param {Map<string, string>|null} [input.peerNames] peer display names (display only)
 * @param {number} [input.now]
 * @param {number} [input.reviewMs]
 * @returns {{action: "skip"|"pin"|"review"|"wait", reason: string, uuid: string,
 *   project_id: number|null, project_name: string, review: object|null}}
 */
export function decideHomePinCandidate({
  projectId = null, project = null, claimed = [], displayName = "", peerIds = [], answer = null,
  allAnswered = true, unreachableSince = {}, peerNames = null, now = Date.now(),
  reviewMs = PEER_UNREACHABLE_REVIEW_MS,
} = {}) {
  const uuid = typeof project?.uuid === "string" ? project.uuid.trim().toLowerCase() : "";
  const projectName = typeof project?.name === "string" ? project.name : "";
  const id = projectId == null || projectId === "" ? null : Number(projectId);
  const base = { uuid: isProjectUuid(uuid) ? uuid : "", project_id: Number.isFinite(id) ? id : null, project_name: projectName };
  if (!project || !isProjectUuid(uuid)) return { action: "skip", reason: "no-usable-project", ...base, review: null };

  const reviewEntry = (reason, peers = [], namesMatch = false) => ({
    uuid,
    project_id: base.project_id,
    project_name: projectName,
    display_name: String(displayName || ""),
    reason,
    peers,
    names_match: namesMatch,
    at: now,
  });
  if (isArchivedProject(project)) {
    return { action: "review", reason: "project-archived", ...base, review: reviewEntry("project-archived") };
  }
  if (Array.isArray(claimed) && claimed.length) {
    return { action: "review", reason: "uuid-used-elsewhere", ...base, review: reviewEntry("uuid-used-elsewhere") };
  }

  const peerIdList = Array.isArray(peerIds) ? peerIds.map(String) : [];
  // A peer answer that never named this uuid is NOT "unknown": it decides nothing (fail closed).
  if (peerIdList.length && !answer) return { action: "wait", reason: "no-answer", ...base, review: null };
  const resolved = answer || { knownPeers: [], unreachable: [] };
  const knownPeers = Array.isArray(resolved.knownPeers) ? resolved.knownPeers : [];
  const unreachable = Array.isArray(resolved.unreachable) ? resolved.unreachable.map(String) : [];
  // No peer entries at all is a pin: with no peer credentials the drain has nothing it can deliver to.
  const decision = peerIdList.length === 0
    ? { action: "pin", reason: "no-peers" }
    : decideHomePin({ allAnswered, knownPeers, unreachablePeers: unreachable, unreachableSince, now, reviewMs });
  if (decision.action !== "review") return { ...decision, ...base, review: null };

  const nameOf = (peerId) => {
    if (!peerNames) return "";
    if (typeof peerNames.get === "function") return peerNames.get(String(peerId)) || "";
    return peerNames[String(peerId)] || "";
  };
  const peers = knownPeers.length
    ? knownPeers.map((peer) => ({
      peer_id: String(peer.peer_id),
      peer_name: nameOf(peer.peer_id),
      known: true,
      name: typeof peer.name === "string" ? peer.name : null,
      unreachable: false,
    }))
    : unreachable.map((peerId) => ({
      peer_id: peerId, peer_name: nameOf(peerId), known: false, name: null, unreachable: true,
    }));
  const namesMatch = knownPeers.some((peer) => typeof peer.name === "string" && peer.name === projectName);
  return { action: "review", reason: decision.reason, ...base, review: reviewEntry(decision.reason, peers, namesMatch) };
}

/** The host state file for this instance. */
export function homePinStatePath(env = process.env) {
  return join(resolveCrowHome(env), "secrets", HOME_PIN_STATE_FILE);
}

/** An empty state document. */
export function emptyHomePinState() {
  return { v: 1, unreachable_since: {}, review: {} };
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * One loaded document, normalised: only a numeric `unreachable_since` entry and an object `review`
 * entry of the right shape survive. Anything else is dropped, so a corrupt file can never name a
 * uuid or a timestamp that decides anything.
 */
export function normaliseHomePinState(doc) {
  const out = emptyHomePinState();
  if (!isObject(doc)) return out;
  const since = isObject(doc.unreachable_since) ? doc.unreachable_since : {};
  for (const [peerId, at] of Object.entries(since)) {
    if (!peerId) continue;
    const ms = Number(at);
    if (Number.isFinite(ms) && ms > 0) out.unreachable_since[peerId] = ms;
  }
  const review = isObject(doc.review) ? doc.review : {};
  for (const [botId, entry] of Object.entries(review)) {
    if (!botId || !isObject(entry)) continue;
    const uuid = typeof entry.uuid === "string" ? entry.uuid.trim().toLowerCase() : "";
    if (!UUID_RE.test(uuid)) continue;
    out.review[botId] = {
      uuid,
      project_id: Number.isFinite(Number(entry.project_id)) ? Number(entry.project_id) : null,
      project_name: typeof entry.project_name === "string" ? entry.project_name : "",
      display_name: typeof entry.display_name === "string" ? entry.display_name : "",
      reason: typeof entry.reason === "string" ? entry.reason : "peer-knows",
      names_match: entry.names_match === true,
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : null,
      peers: Array.isArray(entry.peers)
        ? entry.peers.filter(isObject).map((peer) => ({
          peer_id: typeof peer.peer_id === "string" ? peer.peer_id : "",
          peer_name: typeof peer.peer_name === "string" ? peer.peer_name : "",
          known: peer.known === true,
          name: typeof peer.name === "string" ? peer.name : null,
          unreachable: peer.unreachable === true,
        })).filter((peer) => peer.peer_id !== "")
        : [],
    };
  }
  return out;
}

/** Read the state document. A missing, unreadable or unparsable file is an EMPTY state (never throws). */
export function readHomePinState(env = process.env) {
  try {
    return normaliseHomePinState(JSON.parse(readFileSync(homePinStatePath(env), "utf8")));
  } catch {
    return emptyHomePinState();
  }
}

/**
 * Write the state document: a sibling temp file at mode 0600, renamed over the real path (never a
 * partial file a reader could parse), then chmod 0600 again in case the rename landed on a file with
 * a wider mode. Returns false when it could not be written (secrets/ read-only): the caller decides
 * whether that matters (the pin writes are unaffected; only the card and the 7-day clock are).
 */
export function writeHomePinState(state, env = process.env) {
  try {
    const path = homePinStatePath(env);
    ensureSecretsDir(join(resolveCrowHome(env), "secrets"));
    const tmp = `${path}.tmp-${process.pid}`;
    const body = `${JSON.stringify(normaliseHomePinState(state), null, 2)}\n`;
    writeFileSync(tmp, body, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pin ONE bot the owner confirmed on the review card (the converter's own write path, so the pin is
 * always sealed the same way).
 *
 * IT RE-READS EVERYTHING THE CARD WAS WRITTEN FROM. The row must still verify, the definition must
 * still name that `project_id`, and `project_spaces.uuid` must still BE the uuid the owner saw — a
 * project that moved under the card is refused (`uuid-changed`) instead of confirmed blindly. The
 * statement is pinned on the verified row (the store's `expect*` rule), so a write that raced with a
 * bot's edit lands nowhere.
 *
 * @returns {Promise<{ok: boolean, reason?: "no-review"|"unverified"|"uuid-changed"|"stale"}>}
 */
export async function pinReviewedBot(db, { botId, uuid } = {}) {
  const wanted = typeof uuid === "string" ? uuid.trim().toLowerCase() : "";
  if (!botId || !UUID_RE.test(wanted)) return { ok: false, reason: "no-review" };
  let row = null;
  try {
    const { rows } = await db.execute({ sql: "SELECT * FROM pi_bot_defs WHERE bot_id=?", args: [String(botId)] });
    row = rows?.[0] || null;
  } catch { return { ok: false, reason: "unverified" }; }
  if (!row) return { ok: false, reason: "unverified" };
  const verdict = await verifyBotRows(db, [row]);
  if (!verdict[0]?.ok) return { ok: false, reason: "unverified" };
  const projectId = row.project_id == null ? null : Number(row.project_id);
  if (projectId === null) return { ok: false, reason: "uuid-changed" };
  try {
    const { rows } = await db.execute({ sql: "SELECT uuid FROM project_spaces WHERE id=?", args: [projectId] });
    const current = typeof rows?.[0]?.uuid === "string" ? rows[0].uuid.trim().toLowerCase() : "";
    if (current !== wanted) return { ok: false, reason: "uuid-changed" };
  } catch { return { ok: false, reason: "uuid-changed" }; }

  let def = {};
  try { def = JSON.parse(row.definition || "{}") || {}; } catch { def = {}; }
  try {
    const r = await writeBotDef(db, {
      bot_id: String(botId),
      definition: { ...def, [HOME_PROJECT_UUID_KEY]: wanted },
      expectDefinition: row.definition ?? null,
      expectEnabled: row.enabled,
      expectProjectId: row.project_id,
    });
    if (Number(r && r.rowsAffected) > 0) return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.code === "BOT_DEF_UNVERIFIED" ? "unverified" : "stale" };
  }
  return { ok: false, reason: "stale" };
}

/** Remove a bot's review entry (the owner answered it, or the question no longer applies). */
export function clearHomePinReview(botId) {
  const state = readHomePinState();
  if (!Object.prototype.hasOwnProperty.call(state.review, String(botId))) return false;
  delete state.review[String(botId)];
  writeHomePinState(state);
  return true;
}