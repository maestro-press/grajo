/**
 * The SYNC DOOR LEDGER (F1 §3.5, PR2 T12): `<CROW_HOME>/secrets/sync-door.json`, per bot, bounded.
 *
 * WHY A HOST FILE. The door's rules about a bot's own writes must survive a restart and must not be
 * writable by the bot they constrain. crow.db is bound read-write into every contained bot; the 0700
 * `secrets/` dir is not. So the door's record lives there, through the shared file engine
 * (`servers/shared/host-ledger.js`: hardened reader, `O_EXCL` cross-process lock, atomic write), and
 * holds NOTHING PER ROW — that is what keeps it bounded however many calls a bot makes (N3):
 *
 *   { "bots": { "<bot_id>": {
 *       "memories_hw": <int>,                          // the highest memory id this bot may have sent
 *       "ctx_created": { "<project_uuid>": [ "<section_key>", … ≤ 200 ] }
 *   } } }
 *
 * WHAT EACH FIELD IS FOR.
 *
 *   - `memories_hw` is the bot's high-water mark. An insert needs `memories_hw < id` AND
 *     `idInRange("memories", id)` (the instance's own window, `servers/shared/sync-outbox-seal.js`), so
 *     a bot cannot re-insert an id it already sent (a peer would see a second, possibly different row
 *     at the same id) and cannot jump past the instance's window (S28's per-origin id bound).
 *   - `ctx_created` is the set of context sections THIS bot created through the door. It is the whole
 *     of the creator rule (OQ3): the bot may update or delete only what it created, and the cap (200
 *     per project) is what keeps a hostile bot from filling the file.
 *
 * THERE IS NO RAMBLE RECORD, because the door serves no Ramble table (the F1 review: a bot can rewrite
 * an owner's Ramble row in crow.db and there is no host-held authorship record to check it against, so
 * every Ramble change stays local — `servers/shared/sync-door-policy.js`). A file written by an
 * earlier version still carrying its `ramble_created` set is READ: the field is ignored (see
 * `normaliseLedger`), never a reason to fail a call.
 *
 * The prefix rule (`botContextPrefix`, `servers/shared/sync-door-policy.js`) is the second half of the
 * same defence: without it a bot could delete an owner section locally and re-insert its own content
 * under the owner's key, which a peer applies as an upsert.
 *
 * A MISSING FILE IS AN EMPTY LEDGER (the door's record has no era: it holds only windows, and losing
 * them costs a bot one refusal, never data). An UNSAFE or CORRUPT file THROWS: `secrets/` is not
 * somewhere a bot can write, so damage there is an operator problem, and every caller refuses the call
 * rather than silently starting over.
 *
 * THE LEGACY-KEY LIST, `<CROW_HOME>/secrets/sync-door-legacy-bot-keys.json`, is the boot converter's
 * output (`servers/gateway/boot/sync-door-legacy-keys.js`): every EXISTING context section whose key
 * already starts with `bot.` (expected: none). The door refuses every listed key until the owner
 * renames it, because such a section predates the prefix convention and no bot may claim it.
 *
 * A LISTED KEY IS A TOMBSTONE, and only an owner action removes it (`scripts/cli/sync-door-legacy-keys.mjs`).
 * The converter never prunes: pruning on "the section no longer exists" would hand the protection
 * away, because a bot could delete the owner's section, wait for the pass, re-create it and push it
 * through the door over the owner's copy on every peer. The unbounded growth that pruning was meant
 * to bound does not exist (a real instance's list is empty), and the CLI refuses to forget a key
 * whose section is still there.
 *
 * A MISSING OR UNREADABLE LIST IS NOT AN EMPTY LIST (I4). The door asks
 * `readSyncDoorLegacyKeyState`, and until the first snapshot exists every `bot.` context key is
 * refused — the first seconds after boot are exactly when a bot could otherwise claim a legacy key.
 */
import { join } from "node:path";

import { ensureSecretsDir } from "./secrets-dir.js";
import { resolveCrowHome } from "./crow-home.js";
import { HostLedgerError, readLedgerFile, updateLedger } from "./host-ledger.js";

/** The ledger's file name inside `secrets/`. */
export const SYNC_DOOR_LEDGER_FILENAME = "sync-door.json";
/** The boot converter's legacy-key list, inside `secrets/`. */
export const SYNC_DOOR_LEGACY_KEYS_FILENAME = "sync-door-legacy-bot-keys.json";

/** How many context sections one bot may create per project (§3.5). */
export const SYNC_DOOR_CTX_CAP = 200;

/** A bot id this ledger will record. Anything else is refused rather than written. */
const BOT_ID_RE = /^[A-Za-z0-9._@:-]{1,128}$/;
/** A project uuid (`project_spaces.uuid`). */
const UUID_RE = /^[0-9a-f]{32}$/;

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** `<CROW_HOME>/secrets/sync-door.json`. */
export function syncDoorLedgerPath(env = process.env) {
  return join(resolveCrowHome(env), "secrets", SYNC_DOOR_LEDGER_FILENAME);
}

/** `<CROW_HOME>/secrets/sync-door-legacy-bot-keys.json`. */
export function syncDoorLegacyKeysPath(env = process.env) {
  return join(resolveCrowHome(env), "secrets", SYNC_DOOR_LEGACY_KEYS_FILENAME);
}

function emptyLedger() {
  return { v: 1, bots: {} };
}

/**
 * This file's schema, normalized and BOUNDED: only a well-formed bot id, a non-negative safe
 * `memories_hw`, a well-formed project uuid and at most `SYNC_DOOR_CTX_CAP` string keys survive. A
 * hand-edited file can therefore never grow past the cap this module writes.
 *
 * AN OLD FILE'S `ramble_created` SET IS SIMPLY NOT READ: it is not copied into `out`, so a file
 * written by the version that recorded it stays readable and the field means nothing (no call fails
 * because of it).
 */
function normaliseLedger(doc) {
  const out = emptyLedger();
  if (!isObject(doc) || !isObject(doc.bots)) return out;
  for (const [botId, entry] of Object.entries(doc.bots)) {
    if (!BOT_ID_RE.test(botId) || !isObject(entry)) continue;
    const bot = { memories_hw: 0, ctx_created: {} };
    const hw = Number(entry.memories_hw);
    if (Number.isSafeInteger(hw) && hw > 0) bot.memories_hw = hw;
    const created = isObject(entry.ctx_created) ? entry.ctx_created : {};
    for (const [uuid, keys] of Object.entries(created)) {
      const project = typeof uuid === "string" ? uuid.trim().toLowerCase() : "";
      if (!UUID_RE.test(project) || !Array.isArray(keys)) continue;
      const clean = [...new Set(keys.filter((k) => typeof k === "string" && k !== ""))].slice(0, SYNC_DOOR_CTX_CAP);
      if (clean.length) bot.ctx_created[project] = clean;
    }
    out.bots[botId] = bot;
  }
  return out;
}

function readDoc(path) {
  const st = readLedgerFile(path, {
    label: "sync door ledger", maxBytes: 4 * 1024 * 1024, unreadableCode: "SYNC_DOOR_LEDGER_UNREADABLE",
  });
  if (st.unsafe || st.corrupt) {
    throw new HostLedgerError("SYNC_DOOR_LEDGER_CORRUPT", `sync door ledger ${path} is ${st.unsafe ? "not a private regular file" : "corrupt"}; left untouched`);
  }
  if (!st.exists) return emptyLedger();
  return normaliseLedger(st.doc);
}

/**
 * The whole ledger, normalized. Throws `HostLedgerError` when the file is unreadable, unsafe or
 * corrupt — every caller then refuses the call (fail closed).
 */
export function readSyncDoorLedger(env = process.env) {
  return readDoc(syncDoorLedgerPath(env));
}

/** ONE bot's record, or an empty one. Throws like `readSyncDoorLedger`. */
export function syncDoorBotRecord(botId, env = process.env) {
  const doc = readSyncDoorLedger(env);
  const entry = doc.bots[botId];
  return {
    memories_hw: Number.isSafeInteger(entry?.memories_hw) ? entry.memories_hw : 0,
    ctx_created: entry && isObject(entry.ctx_created) ? { ...entry.ctx_created } : {},
  };
}

/** One read-modify-write under the file engine's lock; `mutate` runs on the normalized document. */
function mutateLedger(botId, mutate, env) {
  if (!BOT_ID_RE.test(String(botId ?? ""))) throw new HostLedgerError("SYNC_DOOR_BAD_BOT", "sync door ledger: not a bot id");
  const path = syncDoorLedgerPath(env);
  ensureSecretsDir(join(resolveCrowHome(env), "secrets"));
  return updateLedger(path, (state) => {
    const doc = state;
    const bot = doc.bots[botId] || (doc.bots[botId] = { memories_hw: 0, ctx_created: {} });
    const res = mutate(bot);
    if (res && res.write === false) return { write: false, value: res.value };
    return { doc, value: res ? res.value : undefined };
  }, {
    // The engine already refused an unsafe or corrupt file before parsing, so this only normalizes
    // and bounds what a hand-edited (but well-formed) document may say.
    parse: (doc, meta) => ({ state: meta.exists ? normaliseLedger(doc) : emptyLedger() }),
    allowCreate: true,
    label: "sync door ledger",
    codes: {
      unreadable: "SYNC_DOOR_LEDGER_UNREADABLE",
      corrupt: "SYNC_DOOR_LEDGER_CORRUPT",
      missing: "SYNC_DOOR_LEDGER_MISSING",
      locked: "SYNC_DOOR_LEDGER_LOCKED",
    },
  });
}

/**
 * The bot has now sent this memory id: raise its high-water mark to it. Never lowers, so a replayed
 * accept cannot widen the window. Answers the effective mark.
 * @returns {number}
 */
export function noteSyncDoorMemory(botId, id, env = process.env) {
  if (!Number.isSafeInteger(id) || id < 1) throw new TypeError("noteSyncDoorMemory needs a positive memory id");
  return mutateLedger(botId, (bot) => {
    if (Number.isSafeInteger(bot.memories_hw) && bot.memories_hw >= id) return { write: false, value: bot.memories_hw };
    bot.memories_hw = id;
    return { value: id };
  }, env);
}

/**
 * Record a context section the bot CREATED through the door. Refused past the per-project cap, and
 * idempotent for a key already recorded.
 * @returns {{ok: true} | {ok: false, reason: "context-cap"}}
 */
export function noteSyncDoorContext(botId, { projectUuid, key } = {}, env = process.env) {
  const uuid = typeof projectUuid === "string" ? projectUuid.trim().toLowerCase() : "";
  if (!UUID_RE.test(uuid) || typeof key !== "string" || key === "") {
    throw new TypeError("noteSyncDoorContext needs a project uuid and a section key");
  }
  return mutateLedger(botId, (bot) => {
    const list = Array.isArray(bot.ctx_created[uuid]) ? bot.ctx_created[uuid] : [];
    if (list.includes(key)) return { write: false, value: { ok: true } };
    if (list.length >= SYNC_DOOR_CTX_CAP) return { write: false, value: { ok: false, reason: "context-cap" } };
    bot.ctx_created[uuid] = [...list, key];
    return { value: { ok: true } };
  }, env);
}

/** Forget one recorded section (the bot deleted it through the door). */
export function forgetSyncDoorContext(botId, { projectUuid, key } = {}, env = process.env) {
  const uuid = typeof projectUuid === "string" ? projectUuid.trim().toLowerCase() : "";
  if (!UUID_RE.test(uuid) || typeof key !== "string") throw new TypeError("forgetSyncDoorContext needs a project uuid and a section key");
  return mutateLedger(botId, (bot) => {
    const list = Array.isArray(bot.ctx_created[uuid]) ? bot.ctx_created[uuid] : [];
    if (!list.includes(key)) return { write: false, value: false };
    const next = list.filter((k) => k !== key);
    if (next.length) bot.ctx_created[uuid] = next;
    else delete bot.ctx_created[uuid];
    return { value: true };
  }, env);
}

/* ------------------------------------------------------- the legacy-key list */

let legacyWarned = false;

/**
 * The boot converter's list of existing `bot.`-prefixed sections the door must refuse, and whether
 * the list is USABLE yet.
 *
 * `ready: false` covers a missing file, a file that is not a private regular file, unparsable
 * content and a read failure. It is NOT the same as an empty list: until the first snapshot exists
 * the door refuses EVERY `bot.` context key (I4), so the first seconds of a boot cannot be used to
 * claim a section that predates the prefix convention. Only the boot converter writes the file
 * (`servers/gateway/boot/sync-door-legacy-keys.js`) and only an owner CLI removes a key from it.
 *
 * @returns {{ready: boolean, keys: string[]}}
 */
export function readSyncDoorLegacyKeyState(env = process.env) {
  const path = syncDoorLegacyKeysPath(env);
  let st;
  try {
    st = readLedgerFile(path, { label: "sync door legacy keys", maxBytes: 1024 * 1024, unreadableCode: "SYNC_DOOR_LEGACY_UNREADABLE" });
  } catch {
    if (!legacyWarned) {
      legacyWarned = true;
      console.warn("[sync-door] the legacy bot-key list could not be read; refusing every bot. context key until the next boot writes it");
    }
    return { ready: false, keys: [] };
  }
  if (st.unsafe || st.corrupt) {
    if (!legacyWarned) {
      legacyWarned = true;
      console.warn(`[sync-door] ${path} is ${st.unsafe ? "not a private regular file" : "corrupt"}; refusing every bot. context key until the next boot rewrites it`);
    }
    return { ready: false, keys: [] };
  }
  if (!st.exists) return { ready: false, keys: [] };
  const keys = Array.isArray(st.doc.keys) ? st.doc.keys : [];
  return { ready: true, keys: keys.filter((k) => typeof k === "string" && k !== "").slice(0, 10_000) };
}

/**
 * The listed keys alone. A missing or unusable list answers `[]` — ask
 * `readSyncDoorLegacyKeyState` when the difference matters (the door does).
 * @returns {string[]}
 */
export function readSyncDoorLegacyKeys(env = process.env) {
  return readSyncDoorLegacyKeyState(env).keys;
}

/** Test seam: forget the once-per-process warning. */
export function _resetLegacyKeyWarnings() {
  legacyWarned = false;
}