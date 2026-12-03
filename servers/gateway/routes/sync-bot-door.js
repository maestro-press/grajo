/**
 * THE BOT SYNC DOOR (F1 §3.1–§3.5, PR2 T12): `POST /sync-bot/enqueue`.
 *
 * WHY. A contained bot's memory writes must reach the bot's paired peers, and it must not
 * hold `K_sync` to do it: a sandboxed process has no `secrets/`, so its `emitOrQueue` writes nothing
 * (PR1). This door is the way a bot's write leaves the box from OUTSIDE the gateway. (A bot's Ramble
 * writes are NOT served: see the Ramble rule below.) It carries THREE
 * credentials, all required:
 *
 *   1. a bearer of the door's own path-scoped family `SYNC_BOT_TOKEN` (servers/gateway/local-token.js),
 *      rotated at every boot and written to `secrets/sync-bot-token`; no other family opens this
 *      route and this token opens nothing else;
 *   2. a signed `sync` actor over (bot, thread, gateway) — its own MAC domain in
 *      `scripts/pi-bots/actor-sig.mjs`, and the signing relay signs it only for a live session's own
 *      tuple;
 *   3. the bot's VERIFIED definition (servers/shared/bot-def-store.js): it must verify, be enabled,
 *      select the server the policy names for that table, and carry the owner-vouched home-project
 *      pin (`home_project_uuid`) whose uuid still matches its own `project_id`
 *      (`pinMatchesProject`, servers/shared/bot-home-pin.js). An unpinned bot's door stays CLOSED.
 *
 * The socket must be loopback (a relayed socket IS loopback: the bot's egress relay binds a 127/8
 * address, so the same rule admits the bot's own relay and refuses a tailnet or proxied caller).
 *
 * THE SAME RULE, ONE IMPLEMENTATION (I1). A bot whose definition opted into the core doors
 * (`core_doors: true`) reaches the memory tools at `/memory-bot/mcp`, where the gateway runs
 * `createMemoryServer` ITSELF. That server has a live sync manager, so its emits would otherwise
 * bypass every rule here and reach `emitOrQueue` with the owner's authority. It does not: the bot's
 * memory server is handed an emit adapter (`servers/gateway/core-bot-doors.js`
 * `botSyncEmitAdapter`) that calls `applySyncDoorChange` below — this file's ONE per-change decision
 * — with the bot's verified identity. `applySyncDoorChange` is therefore the single place the
 * door's rules live, shared by the HTTP route and the in-gateway server.
 *
 * THE BODY IS `{table, op, key}` AND NOTHING ELSE. There is no row: the gateway re-reads the LIVE row
 * by key from crow.db and emits THAT. The re-read is honest about what it buys — the bot writes
 * crow.db directly, so it proves only that the row exists as the bot left it, not that a tool wrote
 * it. What the bot gains is the allow-list (`servers/shared/sync-door-policy.js`), home-project scope,
 * the PINNED `project_uuid` on the wire, the server-set lamport, local-only attribution and the caps.
 *
 * THE RULES (§3.2/§3.4/§3.5):
 *   - `memories` is INSERT ONLY until S27. The row must sit in the bot's home project, carry no
 *     `instance_id`, and not be a session summary, a share import or a local-only source. Its id must
 *     be above the bot's own high-water mark (door ledger) and inside the instance's window
 *     (`idInRange`) — so a re-insert and a jump are both refused and an id at 2^63-1 never reaches
 *     the outbox. Memory inserts are SERIALIZED per bot, so ids leave in order.
 *   - `crow_context` is insert/update/delete of the bot's OWN sections only: the key must start with
 *     `botContextPrefix(botId)`, update and delete need the key in this bot's created set, an insert
 *     needs it absent from that set (a re-insert is an update), a delete needs the section locally
 *     ABSENT, and insert/update need the project to be the home one with `device_id IS NULL`. A key
 *     named in the boot converter's tombstone list is refused until the owner removes it, and until
 *     that first list exists the door refuses EVERY context key (a missing list is not an empty one).
 *     Section creation is capped at 200 per project.
 *
 *     THE PREFIX ENCODES THE BOT ID AND NOTHING ELSE (I3): the same bot id on two paired instances
 *     shares a prefix, so a `bot.<hex>.` section is identified per bot id, not per bot row.
 *   - Ramble is NOT SERVED (the F1 review's confirmed bypass): every Ramble table and operation is
 *     refused, so a bot's Ramble writes stay LOCAL and never reach a peer through this door. A bot
 *     writes crow.db directly, so it can rewrite an OWNER's `ramble_marks` row (`origin` is a column
 *     it can set to `local` itself) or an owner's `ramble_eggs` row (which has no origin column at
 *     all) and then ask the door to send that natural key — and a peer applies a Ramble insert as an
 *     UPSERT, which would overwrite the owner's row on every paired Crow. There is no host-held
 *     authorship record for a Ramble row to check against, so the allow-list serves none of them
 *     (`servers/shared/sync-door-policy.js`), and the door answers its fixed refusal.
 *   - DELETES are refused for every table but a bot's own context section (Q1).
 *   - `project_uuid` is OVERWRITTEN with the pin on every row that carries one. The bot cannot steer
 *     its rows into another project, and neither can anything else that can write `project_spaces`.
 *   - NOTHING IS RECORDED WHEN NOTHING WAS EMITTED (I5): the high-water marks and the created sets
 *     move only after `emitOrQueue` really emitted or queued the change. A failed emit answers
 *     `emit-failed` and leaves the ledger exactly as it was, so a retry is not refused as a
 *     re-insert of a row that never left.
 *
 * ATTRIBUTION IS LOCAL. `emitOrQueue(…, {author: "bot:<id>"})` names the bot in the outbox row's
 * `author` column and the host ledger — never on the wire (owner decision Q2(a): no `bot:<id>` in the synced
 * `source`; that is OQ1, a later PR).
 *
 * CAPS live in this process's memory, per bot (§3.5): 120 accepted calls and 60 per (bot, table) per
 * 10 minutes, 30 memory inserts per 10 minutes, and 4 calls in flight. Over a cap the answer is 429
 * with one log line per bot per hour. A REFUSED call consumes no budget: it is counted only when it is
 * accepted, while the in-flight slot (a concurrency bound, not a budget) is held for the work itself.
 *
 * THE DOOR LEDGER (`servers/shared/sync-door-ledger.js`) is the host record: the bot's `memories_hw`
 * and its created context sections. A missing ledger is an empty one; an unsafe or corrupt one refuses
 * the call (fail closed).
 *
 * HOST-ONLY: mounted by the gateway's boot alone (`boot/mcp-mounts.js`, only when the bot core-doors
 * flag is on), and the one decision it exports is used by the gateway's own core-door memory server.
 * Nothing bot-reachable imports this module.
 */
import { Router } from "express";

import { classifyPeer } from "../../shared/peer-class.js";
import { readVerifiedBotDef } from "../../shared/bot-def-store.js";
import { HOME_PROJECT_UUID_KEY, homePinOf, pinMatchesProject } from "../../shared/bot-home-pin.js";
import { buildCrowContextWireRow, contextProjectSyncEnabled, isLocalOnlyMemorySource } from "../../sharing/instance-sync.js";
import { isSummaryMemorySource } from "../../shared/summary-source.js";
import { SYNC_BOT_PATH_RE, SYNC_BOT_TOKEN } from "../local-token.js";
import { emitOrQueue } from "../../shared/sync-emit.js";
import { idInRangeSealed, outboxHighWaterSealed, setOutboxHighWaterSealed } from "../../shared/sync-outbox-seam.js";
import {
  SYNC_DOOR_NOT_ALLOWED, defSelectsServer, isBotOwnContextKey, syncDoorPolicyFor,
} from "../../shared/sync-door-policy.js";
import {
  SYNC_DOOR_CTX_CAP, forgetSyncDoorContext, noteSyncDoorContext, noteSyncDoorMemory,
  readSyncDoorLegacyKeyState, syncDoorBotRecord,
} from "../../shared/sync-door-ledger.js";
import { verifySyncActorSig } from "../../../scripts/pi-bots/actor-sig.mjs";

/** The one path this router serves (§3.1: exact, no child path, no trailing slash). */
export const SYNC_BOT_DOOR_PATH = "/sync-bot/enqueue";
/** The actor-signature kind this door requires. */
export const SYNC_BOT_ACTOR_KIND = "sync";

/* ----------------------------------------------------------------- the caps */

/** The cap window. */
export const SYNC_DOOR_WINDOW_MS = 10 * 60 * 1000;
/** Accepted calls per bot per window. */
export const SYNC_DOOR_CALLS_PER_WINDOW = 120;
/** Accepted calls per (bot, table) per window. */
export const SYNC_DOOR_TABLE_PER_WINDOW = 60;
/** Accepted memory inserts per bot per window. */
export const SYNC_DOOR_MEMORY_INSERTS_PER_WINDOW = 30;
/** Concurrent calls per bot. */
export const SYNC_DOOR_IN_FLIGHT = 4;

/** botId -> { start, calls, tables: Map, memInserts, inFlight } */
const caps = new Map();
/** botId -> the tail of that bot's ledger-write chain (its high-water marks move in order). */
const ledgerChains = new Map();
/** botId -> when the door last logged an over-cap refusal (one line per bot per hour). */
const capLoggedAt = new Map();

/** Test seam: forget every cap counter, chain and log clock. */
export function _resetSyncDoorCaps() {
  caps.clear();
  ledgerChains.clear();
  capLoggedAt.clear();
}

function capsFor(botId, now) {
  let state = caps.get(botId);
  if (!state || now - state.start >= SYNC_DOOR_WINDOW_MS) {
    state = { start: now, calls: 0, tables: new Map(), memInserts: 0, inFlight: 0 };
    caps.set(botId, state);
  }
  return state;
}

/** One line per bot per hour when a cap refuses a call (never the table name, never a key). */
function noteOverCap(botId, now) {
  const last = capLoggedAt.get(botId);
  if (last !== undefined && now - last < 60 * 60 * 1000) return;
  capLoggedAt.set(botId, now);
  console.warn(`[sync-door] ${botId}: refusing calls over its sync door cap for the rest of this window`);
}

/**
 * Serialize `fn` behind this bot's previous ledger write (never rejects the chain). Memory inserts
 * are serialized so ids leave in order, and the two created-set writes are serialized so the 200-entry
 * cap cannot be stepped over by two concurrent inserts that both read a set one short of it.
 */
function serializeLedgerWrite(botId, fn) {
  const prev = ledgerChains.get(botId) || Promise.resolve();
  const run = prev.then(fn, fn);
  ledgerChains.set(botId, run.then(() => {}, () => {}));
  return run;
}

/** Does the write take (or release) a place in the door ledger, so it must be serialized? */
function ledgerWrite(table, op) {
  return (table === "memories" && op === "insert") || (table === "crow_context" && op === "insert");
}

/* ----------------------------------------------------------------- plumbing */

function headerValue(headers, name) {
  const value = headers ? headers[name] : undefined;
  const first = Array.isArray(value) ? value[0] : value;
  return first == null ? null : String(first);
}

function bearerOf(req) {
  const header = req && req.headers ? req.headers.authorization : null;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

/** A fixed, short refusal: never a header, never a key, never an error from anywhere. */
function refuse(res, status, reason) {
  if (res.headersSent) return;
  res.status(status).json({ error: reason });
}

const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** The key object's values for the policy's key columns, or null when the shape is wrong. */
function keyColumnsOf(keyObj, columns) {
  const out = {};
  for (const column of columns) {
    const value = keyObj[column];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" && typeof value !== "number") return null;
    out[column] = value;
  }
  return out;
}

/* ----------------------------------------------------------------- the door */

/**
 * @param {object} o
 * @param {() => object} o.createDbClient opens a crow.db client (closed per request)
 * @param {() => object|null} [o.getSyncManager] the live instance-sync manager, or null
 * @param {object} [o.deps] test seams
 * @param {(db: object, token: string) => Promise<boolean>} [o.deps.validateToken]
 * @param {Function} [o.deps.verifyActor]
 * @param {(db: object, botId: string) => Promise<object>} [o.deps.readDef]
 * @param {() => number} [o.deps.now]
 * @param {object} [o.deps.env] the env `contextProjectSyncEnabled` reads
 * @returns {import("express").Router}
 */
export function syncBotDoorRouter({ createDbClient, getSyncManager, deps = {} } = {}) {
  if (typeof createDbClient !== "function") throw new TypeError("syncBotDoorRouter: createDbClient is required");
  const validateToken = typeof deps.validateToken === "function" ? deps.validateToken : (db, token) => SYNC_BOT_TOKEN.validate(db, token);
  const verifyActor = typeof deps.verifyActor === "function" ? deps.verifyActor : verifySyncActorSig;
  const readDef = typeof deps.readDef === "function" ? deps.readDef : readVerifiedBotDef;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const env = deps.env || process.env;
  const router = Router();

  router.post(SYNC_BOT_DOOR_PATH, async (req, res) => {
    // 0. The EXACT path (F1 §3.1). Express routes non-strictly, so it also answers
    //    `/sync-bot/enqueue/` and a mixed-case spelling; the token family's own scope check would
    //    refuse those, but the route refuses them itself, first, so no other credential can ever be
    //    the thing that decides. `req.path` carries no query string.
    if (!SYNC_BOT_PATH_RE.test(req.path)) return refuse(res, 404, "not-found");

    // 0b. Loopback only (a relayed socket is loopback: the bot's relay binds a 127/8 address). A
    //    tailnet, proxied or direct public caller reaches no handler at all.
    let via = null;
    try { via = classifyPeer(req).via; } catch { via = null; }
    if (via !== "local") return refuse(res, 404, "not-found");

    // 1. The door's own bearer, and nothing else.
    const token = bearerOf(req);
    if (!token) return refuse(res, 401, "unauthorized");

    let db = null;
    let slot = null;
    try {
      db = createDbClient();
      let valid = false;
      try { valid = (await validateToken(db, token)) === true; } catch { valid = false; }
      if (!valid) return refuse(res, 401, "unauthorized");

      // 2. A signed `sync` actor over (bot, thread, gateway).
      const headers = req.headers || {};
      const kind = headerValue(headers, "x-crow-actor-kind");
      const botId = headerValue(headers, "x-crow-actor-id");
      const threadId = headerValue(headers, "x-crow-actor-thread");
      const gatewayType = headerValue(headers, "x-crow-actor-gateway");
      const sig = headerValue(headers, "x-crow-actor-sig");
      let signed = false;
      try {
        signed = kind === SYNC_BOT_ACTOR_KIND && Boolean(botId) && Boolean(sig)
          && verifyActor({ botId, threadId: threadId || undefined, gatewayType: gatewayType || undefined, sig }) === true;
      } catch { signed = false; }
      if (!signed) return refuse(res, 401, "unauthorized");

      // 3. The payload is `{table, op, key}` — never a row.
      const body = isPlainObject(req.body) ? req.body : null;
      if (!body) return refuse(res, 400, "bad-request");
      for (const name of Object.keys(body)) {
        if (name !== "table" && name !== "op" && name !== "key") return refuse(res, 400, "bad-request");
      }
      const table = typeof body.table === "string" ? body.table : null;
      const op = typeof body.op === "string" ? body.op : null;
      if (!table || !op || !isPlainObject(body.key)) return refuse(res, 400, "bad-request");

      // 4. The per-change decision (the verified definition, the allow-list, the pin, the rules, the
      //    emit and the door-ledger record) lives in `applySyncDoorChange`, shared with the gateway's
      //    own core-door memory server so a bot can never reach `emitOrQueue` with the owner's
      //    authority by a second path.
      //
      // 5. The caps: an in-flight slot now (a concurrency bound), the budget only on acceptance.
      const at = now();
      const state = capsFor(botId, at);
      if (state.inFlight >= SYNC_DOOR_IN_FLIGHT) {
        noteOverCap(botId, at);
        return refuse(res, 429, "too-many");
      }
      state.inFlight += 1;
      slot = state;

      const overBudget = () => {
        if (state.calls >= SYNC_DOOR_CALLS_PER_WINDOW) return true;
        if ((state.tables.get(table) || 0) >= SYNC_DOOR_TABLE_PER_WINDOW) return true;
        return table === "memories" && op === "insert" && state.memInserts >= SYNC_DOOR_MEMORY_INSERTS_PER_WINDOW;
      };
      if (overBudget()) {
        noteOverCap(botId, at);
        return refuse(res, 429, "too-many");
      }

      const work = () => applySyncDoorChange({
        db, botId, table, op, key: body.key, env, getSyncManager, readDef,
      });
      const outcome = ledgerWrite(table, op) ? await serializeLedgerWrite(botId, work) : await work();
      if (!outcome.ok) return refuse(res, outcome.status || 403, outcome.reason);

      // Accepted: this call now counts against the budget (a refused one never does).
      state.calls += 1;
      state.tables.set(table, (state.tables.get(table) || 0) + 1);
      if (table === "memories" && op === "insert") state.memInserts += 1;
      return res.json({ ok: true, queued: outcome.queued === true });
    } catch (err) {
      // Never the error text: the door's answers are fixed.
      try { console.warn(`[sync-door] refused a call: ${err && err.code ? err.code : "error"}`); } catch { /* logging is best effort */ }
      return refuse(res, 403, "refused");
    } finally {
      if (slot) slot.inFlight = Math.max(0, slot.inFlight - 1);
      if (db) { try { db.close(); } catch { /* closed */ } }
    }
  });

  return router;
}

/**
 * THE per-change decision, for BOTH callers (I1): the HTTP route above, and the gateway's own
 * core-door memory server (`core-bot-doors.js` `botSyncEmitAdapter`), which runs the SAME
 * `createMemoryServer` in-process with a live sync manager. Everything that makes a bot's change
 * safe lives here and only here, so there is no second path to `emitOrQueue` with the owner's
 * authority.
 *
 * Steps: the verified/enabled definition, the frozen allow-list and the server it selected, the
 * home-project pin, the rule for this table/op (re-reading the LIVE row), the one emit, and the door
 * ledger record — which is written ONLY once the emit really emitted or queued something. The frozen
 * list serves `memories` and `crow_context`; a bot's Ramble writes are refused here and stay local.
 *
 * @param {{db: object, botId: string, table: string, op: string, key: object, env?: object,
 *   getSyncManager?: () => object|null, readDef?: Function}} o
 * @returns {Promise<{ok: true, queued: boolean} | {ok: false, reason: string, status?: number}>}
 */
export async function applySyncDoorChange({ db, botId, table, op, key, env = process.env, getSyncManager, readDef = readVerifiedBotDef }) {
  const deny = (reason, status = 403) => ({ ok: false, reason, status });

  // The verified definition: verified, enabled, and it selected the server this table needs.
  let read = null;
  try { read = await readDef(db, botId); } catch { read = null; }
  if (!read || read.ok !== true) {
    if (read && read.reason && read.reason !== "unknown-bot") {
      console.warn(`[bot-def] ${botId} settings could not be verified (${read.reason}); the sync door refused it`);
    }
    return deny("forbidden");
  }
  if (Number(read.row?.enabled) !== 1) return deny("forbidden");

  const rule = syncDoorPolicyFor(table, op);
  if (!rule.ok) return deny(SYNC_DOOR_NOT_ALLOWED);
  if (!defSelectsServer(read.def, rule.server)) return deny(SYNC_DOOR_NOT_ALLOWED);
  const keys = keyColumnsOf(isPlainObject(key) ? key : null, rule.keys);
  if (!keys) return deny("bad-request", 400);

  // The pin: present, and it still names this definition's own home project.
  const projectId = read.row?.project_id == null ? null : Number(read.row.project_id);
  const pinState = await pinMatchesProject(read, db);
  if (!pinState.ok) return deny(pinState.reason === "no-pin" ? "not-pinned" : "pin-mismatch");
  const pin = pinState.pin;
  if (projectId === null || !Number.isFinite(projectId)) return deny("not-pinned");

  let wireRow = null;

  if (table === "memories") {
    const id = Number(keys.id);
    if (!Number.isSafeInteger(id) || id < 1) return deny("bad-request", 400);
    const { rows } = await db.execute({ sql: "SELECT * FROM memories WHERE id = ?", args: [id] });
    const row = rows?.[0] || null;
    if (!row) return deny("no-row");
    // Home project only (C1): the row names no other project, and it is not an instance-local row.
    if (row.project_id == null || Number(row.project_id) !== projectId) return deny("project-mismatch");
    if (row.instance_id != null && String(row.instance_id) !== "") return deny("instance-row");
    const source = typeof row.source === "string" ? row.source : "";
    if (isSummaryMemorySource(source)) return deny("summary-source");
    if (source.startsWith("shared:")) return deny("share-import-source");
    if (isLocalOnlyMemorySource(source)) return deny("local-only-source");

    // The bot's own window: above its high-water mark, and inside the instance's (N1/N3).
    let record = null;
    try { record = syncDoorBotRecord(botId, env); } catch { return deny("ledger"); }
    const botHw = Number.isSafeInteger(record.memories_hw) ? record.memories_hw : 0;
    if (id <= botHw) return deny("re-insert");
    if (!idInRangeSealed("memories", id)) return deny("out-of-range");

    // The wire row: memory-write's own column set, with the PINNED project uuid.
    wireRow = {
      id,
      content: row.content ?? null,
      category: row.category ?? null,
      context: row.context ?? null,
      tags: row.tags ?? null,
      source: row.source ?? null,
      importance: row.importance ?? null,
      instance_id: null,
      project_id: projectId,
      project_uuid: pin,
    };
  } else if (table === "crow_context") {
    const sectionKey = typeof keys.section_key === "string" ? keys.section_key : "";
    if (!sectionKey) return deny("bad-request", 400);
    if (!isBotOwnContextKey(sectionKey, botId)) return deny("prefix");
    // A missing or unreadable tombstone list is NOT an empty list (I4): until the boot converter has
    // written its first snapshot, every context key is refused.
    const legacy = readSyncDoorLegacyKeyState(env);
    if (!legacy.ready) return deny("legacy-unready");
    if (legacy.keys.includes(sectionKey)) return deny("legacy-key");
    if (!contextProjectSyncEnabled(env)) return deny("context-sync-off");

    let record = null;
    try { record = syncDoorBotRecord(botId, env); } catch { return deny("ledger"); }
    const created = Array.isArray(record.ctx_created?.[pin]) ? record.ctx_created[pin] : [];
    const mine = created.includes(sectionKey);

    if (op === "delete") {
      // A delete is only ever a section this bot created, and only while the section is LOCALLY
      // ABSENT (the bot deleted it first). The creator check comes first so a bot probing owner
      // sections learns nothing about what exists.
      if (!mine) return deny("not-created");
      const { rows } = await db.execute({
        sql: "SELECT 1 AS present FROM crow_context WHERE section_key = ? AND device_id IS NULL AND project_id = ?",
        args: [sectionKey, projectId],
      });
      if (rows && rows.length) return deny("row-exists");
      wireRow = { section_key: sectionKey, device_id: null, project_id: projectId, project_uuid: pin };
    } else {
      const { rows } = await db.execute({
        sql: "SELECT * FROM crow_context WHERE section_key = ? AND device_id IS NULL AND project_id = ?",
        args: [sectionKey, projectId],
      });
      const row = rows?.[0] || null;
      // A global section (project_id NULL) or a device section is not found here, so it is refused
      // with the same fixed answer as a missing row.
      if (!row) return deny("no-row");
      if (op === "insert") {
        if (mine) return deny("re-insert");
        if (created.length >= SYNC_DOOR_CTX_CAP) return deny("context-cap");
      } else if (!mine) {
        return deny("not-created");
      }
      wireRow = buildCrowContextWireRow(row, pin);
    }
  } else {
    // NOTHING ELSE IS SERVED: the frozen allow-list names `memories` and `crow_context` only (Ramble is
    // off it, and a bot's Ramble writes stay local), so this branch is unreachable through the policy —
    // it is here so a future allow-list entry that this function does not implement is REFUSED rather
    // than emitted unjudged.
    return deny(SYNC_DOOR_NOT_ALLOWED);
  }

  // The one emit. `author` is LOCAL only: the outbox column and the ledger, never the wire row.
  // NOTHING IS EMITTED IS NOTHING RECORDED (I5): a null / false / 0 result means the change did not
  // leave (no seal, no door, a row the live path filters), so the answer is a fixed refusal and the
  // ledger stays exactly as it was — a retry after the cause is fixed is not a re-insert.
  let queued = false;
  try {
    const manager = typeof getSyncManager === "function" ? getSyncManager() : null;
    const result = await emitOrQueue(manager, db, table, op, wireRow, { author: `bot:${botId}` });
    if (!emitted(result)) return deny("emit-failed", 503);
    queued = Boolean(result && result.queued);
  } catch {
    return deny("emit-failed", 503);
  }

  // §3.5: an ACCEPTED memory insert moves both high-waters. The bot's own mark is the door ledger's
  // (it refuses the next id at or below it, which is what stops a re-insert); the instance's moves
  // best-effort (the seal already advanced it on the queue path).
  if (table === "memories") {
    try {
      const hw = outboxHighWaterSealed("memories");
      if (Number.isSafeInteger(hw) && Number(keys.id) > hw) setOutboxHighWaterSealed("memories", Number(keys.id));
    } catch { /* best effort: the row is already emitted */ }
    try { noteSyncDoorMemory(botId, Number(keys.id), env); } catch { /* best effort */ }
  }
  if (table === "crow_context") {
    try {
      if (op === "delete") forgetSyncDoorContext(botId, { projectUuid: pin, key: keys.section_key }, env);
      else if (op === "insert") noteSyncDoorContext(botId, { projectUuid: pin, key: keys.section_key }, env);
    } catch { /* best effort: a failed ledger write only costs a later refusal */ }
  }
  return { ok: true, queued };
}

/**
 * Did `emitOrQueue` really emit or queue this change?
 *
 * The live manager answers a lamport (a number); the queue door answers `{queued: true, lamport, …}`;
 * a manager whose feeds are off, a row the live path filters or any internal failure answers `null`,
 * and the seal-less / door-less path answers `null` too. Only the first two are an emit.
 */
function emitted(result) {
  if (result === null || result === undefined) return false;
  if (typeof result === "number") return Number.isFinite(result);
  if (typeof result === "object") return true;
  return result === true;
}

/** Re-exported so a caller (and the tests) can name the pin key this door reads. */
export { HOME_PROJECT_UUID_KEY, homePinOf };