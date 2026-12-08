/**
 * The OWNER SHARE LEDGER: who granted which bot which project, kept OUTSIDE crow.db — host-only.
 *
 * WHY A FILE. `project_bot_shares` lives in crow.db, which every contained bot has read-write, and
 * a grant is authority: it decides file roots at spawn, the MCP mounts a bot may call, and the
 * remote-proxy blocks. A bot could write itself a `read_write` row. So the AUTHORITY is this file,
 * in `<CROW_HOME>/secrets/` (0700, never bound into a bot) and the crow.db row is a MIRROR kept for
 * display, audit joins and older readers.
 *
 * SHAPE (`secrets/bot-shares.json`, 0600):
 *
 *   { v: 1, gen: <n>,
 *     live: { "<project_id>:<bot_id>": { level, project_uuid, granted_at, g } },
 *     tomb: { "<project_id>:<bot_id>": <g> } }
 *
 *   - `project_uuid` binds an entry to the project ROW it was granted on (`project_spaces.uuid`,
 *     read at grant time): a reader that sees another uuid for that id treats the share as absent,
 *     so a deleted-and-reused project id can never inherit a grant.
 *   - `g` is the ledger generation the entry was written at; a revoke moves the entry to `tomb`
 *     (kept, never reused), so a row written later for that pair is never read as a grant.
 *   - `gen` only stamps `g`; nothing security-relevant is derived from it.
 *
 * THE ERA (`secrets/bot-share-era.json`, the bot-def era reader). `pre-era` → the rows decide, as
 * they did before this ledger existed (tests only). `converted` → the ledger decides. Anything else
 * (absent, failed, unreadable) → no shares at all (HELD, never acted on).
 *
 * READS go through the hardened reader (`readLedgerFile`: O_NOFOLLOW, judged from the open fd, this
 * user's, no group/other bits, size-capped); anything unsafe, unreadable or unparseable is a
 * refusal, never "empty". WRITES go through the shared secrets-file engine (`updateLedger`: the
 * cross-process lock `secrets-file-lock`-style `<file>.lock`, temp + fsync + rename + dir fsync).
 * A write only ever CREATES the file before the conversion (the boot converter's empty ledger):
 * afterwards a missing file is a fault to restore, never a fresh start.
 *
 * REVOKES RECORD THEMSELVES, OR THE ROW STAYS. A revoke can only take authority away, so every
 * revoke path attempts the write whatever the era says (a held era with a readable file still gets
 * its tombstone). The write is not best effort: when it cannot be recorded — unsafe, corrupt,
 * missing after the conversion, locked — it throws, and the caller then changes no row either, so a
 * share is never half-revoked. The authority is this file, so a row no ledger entry accounts for is
 * worth nothing anyway; what the owner must not see is a row that LOOKS revoked while nothing
 * recorded it.
 *
 * Bot-loadable code never imports this module: it calls `servers/shared/bot-share-seam.js`, which
 * this module installs into on import (the gateway's boot converter and `scripts/pi-bots/bridge.mjs`
 * both import it).
 */
import { dirname, join } from "node:path";
import { tokenMacKeyPath } from "./token-mac.js";
import { readBotDefEraState, writeBotDefEraState } from "./bot-def-mac.js";
import { readLedgerFile, updateLedger } from "./host-ledger.js";
import { installBotShareLedger } from "./bot-share-seam.js";

/** The share levels a ledger entry may hold (mirrors `SHARE_LEVELS` in project-bot-shares.js). */
export const BOT_SHARE_LEVELS = Object.freeze(["read", "read_write"]);

export const BOT_SHARE_LEDGER_FILENAME = "bot-shares.json";
export const BOT_SHARE_ERA_FILENAME = "bot-share-era.json";

const LEDGER_VERSION = 1;
const LEDGER_MAX_BYTES = 2 * 1024 * 1024;
const KEY_RE = /^[1-9][0-9]{0,15}:[A-Za-z0-9_.@:-]{1,128}$/;
/** One line per process per hour, at most. */
const UNAVAILABLE_LOG_MS = 60 * 60 * 1000;
let lastUnavailableLogAt = 0;

function keyLocation(opts = {}) {
  const out = {};
  for (const key of ["crowHome", "path", "statePath"]) {
    if (opts[key] !== undefined) out[key] = opts[key];
  }
  return out;
}

function secretsDirOf(opts = {}) {
  return dirname(tokenMacKeyPath(keyLocation(opts)));
}

/** `<CROW_HOME>/secrets/bot-shares.json`. */
export function botShareLedgerPath(opts = {}) {
  return opts.ledgerPath || join(secretsDirOf(opts), BOT_SHARE_LEDGER_FILENAME);
}

/** `<CROW_HOME>/secrets/bot-share-era.json`. */
export function botShareEraStatePath(opts = {}) {
  return opts.eraStatePath || join(secretsDirOf(opts), BOT_SHARE_ERA_FILENAME);
}

/** `{state: "absent"|"unreadable"|"converted"|"failed"|"skipped"|"pre-era"}`. */
export function readBotShareEraState(opts = {}) {
  let path;
  try { path = botShareEraStatePath(opts); } catch { return { state: "unreadable" }; }
  return readBotDefEraState({ ...keyLocation(opts), eraStatePath: path });
}

/** Record the era (atomic, 0600). "converted" is final. */
export function writeBotShareEraState(state, meta = {}, opts = {}) {
  return writeBotDefEraState(state, meta, { ...keyLocation(opts), eraStatePath: botShareEraStatePath(opts) });
}

// ─── the document ──────────────────────────────────────────────────────────

const emptyDoc = () => ({ v: LEDGER_VERSION, gen: 0, live: {}, tomb: {} });

const isoOrNull = (v) => (typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);

/** One key: `<project_id>:<bot_id>` (a project id is digits, so the FIRST colon splits). */
export function shareLedgerKey(projectId, botId) {
  const id = Number(projectId);
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("a project id is a positive integer");
  if (typeof botId !== "string" || botId === "") throw new TypeError("a bot id is a non-empty string");
  const key = `${id}:${botId}`;
  if (!KEY_RE.test(key)) throw new TypeError("a share ledger key has a project id and a bot id");
  return key;
}

/** The bot id an entry key names, or null when the key is not a well-formed one. */
function botOfKey(key) {
  const i = key.indexOf(":");
  return i < 1 ? null : key.slice(i + 1);
}

/** The project id an entry key names, or null. */
function projectOfKey(key) {
  const i = key.indexOf(":");
  if (i < 1) return null;
  const id = Number(key.slice(0, i));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function cleanEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  if (!BOT_SHARE_LEVELS.includes(entry.level)) return null;
  const uuid = entry.project_uuid;
  if (typeof uuid !== "string" || uuid === "" || uuid.length > 128) return null;
  const g = Number(entry.g);
  if (!Number.isSafeInteger(g) || g < 1) return null;
  return { level: entry.level, project_uuid: uuid, granted_at: isoOrNull(entry.granted_at), g };
}

/**
 * The document with every entry judged: an entry that is not a well-formed grant is DROPPED (that
 * denies a share, the safe direction), a document with no readable header is `null` (corrupt).
 */
function cleanDoc(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const gen = Number(doc.gen);
  if (!Number.isSafeInteger(gen) || gen < 0) return null;
  const liveIn = doc.live;
  const tombIn = doc.tomb;
  if (liveIn === undefined || liveIn === null) { /* tolerated: an entry-less ledger */ }
  else if (typeof liveIn !== "object" || Array.isArray(liveIn)) return null;
  const live = {};
  for (const [key, entry] of Object.entries(liveIn || {})) {
    if (!KEY_RE.test(key)) continue;
    const e = cleanEntry(entry);
    if (e) live[key] = e;
  }
  const tomb = {};
  for (const [key, g] of Object.entries(tombIn && typeof tombIn === "object" && !Array.isArray(tombIn) ? tombIn : {})) {
    if (!KEY_RE.test(key)) continue;
    const n = Number(g);
    if (Number.isSafeInteger(n) && n >= 1) tomb[key] = n;
  }
  return { v: LEDGER_VERSION, gen, live, tomb };
}

// ─── reads ─────────────────────────────────────────────────────────────────

/**
 * Read the ledger, hardened.
 *
 * @param {{crowHome?: string, ledgerPath?: string, eraStatePath?: string, eraState?: string}} [opts]
 *   `eraState` is this call's already-read era (so a caller that just read it does not read it
 *   twice); without it the era is read here.
 * @returns {{ok: boolean, doc: object|null, reason: string|null, path: string}}
 *   `ok` with an empty doc when the file is absent and the era has not converted yet; a missing
 *   file AFTER the conversion is not ok (`reason: "missing"`: restore it, never start over).
 */
export function readBotShareLedger(opts = {}) {
  const path = botShareLedgerPath(opts);
  let st;
  try {
    st = readLedgerFile(path, {
      label: "bot share ledger",
      maxBytes: LEDGER_MAX_BYTES,
      unreadableCode: "BOT_SHARE_LEDGER_UNREADABLE",
    });
  } catch {
    return { ok: false, doc: null, reason: "unreadable", path };
  }
  if (st.unsafe) return { ok: false, doc: null, reason: "unsafe", path };
  if (st.corrupt) return { ok: false, doc: null, reason: "corrupt", path };
  if (!st.exists) {
    const era = opts.eraState || readBotShareEraState(opts).state;
    if (era === "converted") return { ok: false, doc: null, reason: "missing", path };
    return { ok: true, doc: emptyDoc(), reason: "absent", path };
  }
  const doc = cleanDoc(st.doc);
  if (!doc) return { ok: false, doc: null, reason: "corrupt", path };
  return { ok: true, doc, reason: null, path };
}

/**
 * The live entry for one (project, bot) pair whatever project uuid it was granted on — `{ level,
 * project_uuid }` — or null. A REVOKE never needs the uuid: the pair is what a tombstone names, and
 * a revoke can only take authority away.
 */
export function ledgerShareForPair(doc, projectId, botId) {
  if (!doc || typeof doc !== "object" || !doc.live) return null;
  let key;
  try { key = shareLedgerKey(projectId, botId); } catch { return null; }
  const entry = doc.live[key];
  return entry ? { level: entry.level, project_uuid: entry.project_uuid } : null;
}

/**
 * The share the ledger holds for (project, bot) — `{ level }` — or null: absent, tombstoned, or
 * granted on a project row whose uuid is not this one.
 */
export function ledgerShareFor(doc, projectId, botId, projectUuid) {
  if (!doc || typeof doc !== "object" || !doc.live) return null;
  let key;
  try { key = shareLedgerKey(projectId, botId); } catch { return null; }
  const entry = doc.live[key];
  if (!entry) return null;
  if (typeof projectUuid !== "string" || projectUuid === "" || entry.project_uuid !== projectUuid) return null;
  return { level: entry.level };
}

/** Does the ledger hold ANY live entry for this bot (a tombstoned pair counts as nothing)? */
export function ledgerHoldsAnyShare(doc, botId) {
  if (!doc || typeof doc !== "object" || !doc.live) return false;
  if (typeof botId !== "string" || botId === "") return false;
  for (const key of Object.keys(doc.live)) {
    if (botOfKey(key) === botId) return true;
  }
  return false;
}

// ─── the era decision ──────────────────────────────────────────────────────

/**
 * Who decides a bot's project shares in this process, and whether they exist at all:
 *   "rows"   — the era is `pre-era`: the crow.db rows decide, exactly as they did before the
 *              ledger (tests only);
 *   "ledger" — the era is `converted` AND the ledger reads clean: the ledger decides;
 *   "none"   — everything else (held era, unreadable/unsafe/corrupt/missing ledger): no shares.
 *              One log line per process per hour.
 */
export function botShareDecision(opts = {}) {
  const era = readBotShareEraState(opts).state;
  if (era === "pre-era") return "rows";
  if (era !== "converted") {
    logShareLedgerUnavailable(`era-${era}`);
    return "none";
  }
  const ledger = readBotShareLedger({ ...opts, eraState: era });
  if (ledger.ok) return "ledger";
  logShareLedgerUnavailable(ledger.reason || "unreadable");
  return "none";
}

/**
 * `<entry> no project shares apply`, at most once an hour in this process. Only the reason (a fixed
 * word) is printed: the ledger's content never is.
 */
export function logShareLedgerUnavailable(reason, { log = console, now = Date.now() } = {}) {
  if (now - lastUnavailableLogAt < UNAVAILABLE_LOG_MS) return false;
  lastUnavailableLogAt = now;
  const why = typeof reason === "string" && /^[a-z-]{1,40}$/.test(reason) ? reason : "unavailable";
  try {
    log.warn(`[bot-shares] share ledger unavailable (${why}); no project shares apply`);
  } catch { /* the line is best effort */ }
  return true;
}

/** Test seam: forget the log throttle (and nothing else). */
export function _resetShareLedgerLogForTest() {
  lastUnavailableLogAt = 0;
}

// ─── writes (owner-side only) ──────────────────────────────────────────────

/** The era this write belongs to (`opts.eraState` when the caller already read it). */
function eraStateOf(opts = {}) {
  return opts.eraState || readBotShareEraState(opts).state;
}

/**
 * @param {{allowCreate?: boolean}} [options] `allowCreate` overrides the era rule below. The two
 *   callers that pass it are the boot converter (an EMPTY ledger grants nothing) and a GRANT (it
 *   writes exactly the one entry the owner asked for); a REVOKE never passes it.
 */
function mutateLedger(opts, mutate, { allowCreate } = {}) {
  return updateLedger(botShareLedgerPath(opts), mutate, {
    label: "bot share ledger",
    // A MISSING ledger is never STARTED OVER by a revoke: after the conversion the file is the whole
    // record (every live entry, every tombstone), so a missing one is a fault to restore by hand.
    // A revoke then cannot be recorded — it throws, and its caller leaves the row alone (the
    // decision stays "none") — and a store grant refuses before it gets here (`ledger_unavailable`,
    // the store's `botShareDecision` is "none" without a readable ledger). `writeLedgerGrant` itself
    // may still create the file: it writes exactly the single entry the owner asked for, and the
    // converter's empty creation grants nothing at all.
    allowCreate: allowCreate === undefined ? eraStateOf(opts) !== "converted" : allowCreate === true,
    parse: (doc) => {
      if (doc === null) return { state: emptyDoc() };
      const cleaned = cleanDoc(doc);
      return cleaned ? { state: cleaned } : { corrupt: true };
    },
    codes: {
      unreadable: "BOT_SHARE_LEDGER_UNREADABLE",
      corrupt: "BOT_SHARE_LEDGER_CORRUPT",
      missing: "BOT_SHARE_LEDGER_MISSING",
      locked: "BOT_SHARE_LEDGER_LOCKED",
    },
  });
}

const withGen = (state, gen, live, tomb) => ({
  v: LEDGER_VERSION, gen, live, tomb,
});

/**
 * Record one grant (an owner action). `projectUuid` is the shared project row's uuid as the caller
 * read it, so the entry can never be inherited by a later project reusing that id. A missing ledger
 * is created by this write (it holds exactly this entry, which is what the owner asked for).
 * @returns {{gen: number, level: string}}
 */
export function writeLedgerGrant({ projectId, botId, level, projectUuid, grantedAt } = {}, opts = {}) {
  if (!BOT_SHARE_LEVELS.includes(level)) throw new TypeError(`unknown share level ${String(level)}`);
  if (typeof projectUuid !== "string" || projectUuid === "" || projectUuid.length > 128) {
    throw new TypeError("a share ledger grant needs the project row's uuid");
  }
  const id = String(botId);
  const key = shareLedgerKey(projectId, id);
  return mutateLedger(opts, (state) => {
    const gen = state.gen + 1;
    const live = { ...state.live };
    const tomb = { ...state.tomb };
    delete tomb[key];
    live[key] = { level, project_uuid: projectUuid, granted_at: isoOrNull(grantedAt) || new Date().toISOString(), g: gen };
    return { doc: withGen(state, gen, live, tomb), value: { gen, level } };
  }, { allowCreate: true });
}

/** Revoke one pair: the entry moves to `tomb` (kept, never reused). */
export function writeLedgerRevoke({ projectId, botId } = {}, opts = {}) {
  const key = shareLedgerKey(projectId, botId);
  return mutateLedger(opts, (state) => {
    if (!state.live[key] && state.tomb[key] !== undefined) return { write: false, value: { gen: state.gen, changed: false } };
    const gen = state.gen + 1;
    const live = { ...state.live };
    const tomb = { ...state.tomb };
    delete live[key];
    tomb[key] = gen;
    return { doc: withGen(state, gen, live, tomb), value: { gen, changed: true } };
  });
}

function revokeMatching(opts, match) {
  return mutateLedger(opts, (state) => {
    const keys = Object.keys(state.live).filter(match);
    if (!keys.length) return { write: false, value: { gen: state.gen, revoked: 0 } };
    const gen = state.gen + 1;
    const live = { ...state.live };
    const tomb = { ...state.tomb };
    for (const key of keys) {
      delete live[key];
      tomb[key] = gen;
    }
    return { doc: withGen(state, gen, live, tomb), value: { gen, revoked: keys.length } };
  });
}

/** Revoke every live entry this bot holds (a deleted bot inherits nothing if its id comes back). */
export function writeLedgerRevokeAllForBot(botId, opts = {}) {
  const id = String(botId);
  return revokeMatching(opts, (key) => botOfKey(key) === id);
}

/** Revoke every live entry pointing at this project (a deleted project's shares die with it). */
export function writeLedgerRevokeAllForProject(projectId, opts = {}) {
  const id = Number(projectId);
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("a project id is a positive integer");
  return revokeMatching(opts, (key) => projectOfKey(key) === id);
}

/**
 * Create the empty ledger if there is none (the boot converter). An existing file is never touched,
 * whatever it holds: a bot could not have written it, but a damaged one must be restored by hand,
 * not overwritten. Throws when the ledger is there and unusable, or when it cannot be written.
 * @returns {{created: boolean, gen: number}}
 */
export function createBotShareLedger(opts = {}) {
  // The one creation: an EMPTY ledger grants nothing, so it may be made at any era. It never
  // overwrites (see above).
  return mutateLedger(opts, (state, meta) => {
    if (meta.exists) return { write: false, value: { created: false, gen: state.gen } };
    return { doc: withGen(state, state.gen, { ...state.live }, { ...state.tomb }), value: { created: true, gen: state.gen } };
  }, { allowCreate: true });
}

/** (Re)install this module into the import-free seam. Done once on import. */
export function installBotShareLedgerImpl() {
  installBotShareLedger({
    decision: (opts) => botShareDecision(opts),
    snapshot: (opts) => readBotShareLedger(opts),
    shareFor: (doc, projectId, botId, projectUuid) => ledgerShareFor(doc, projectId, botId, projectUuid),
    shareForPair: (doc, projectId, botId) => ledgerShareForPair(doc, projectId, botId),
    holdsAny: (doc, botId) => ledgerHoldsAnyShare(doc, botId),
    grant: (grant, opts) => writeLedgerGrant(grant, opts),
    revoke: (pair, opts) => writeLedgerRevoke(pair, opts),
    revokeAllForBot: (botId, opts) => writeLedgerRevokeAllForBot(botId, opts),
    revokeAllForProject: (projectId, opts) => writeLedgerRevokeAllForProject(projectId, opts),
  });
}
installBotShareLedgerImpl();