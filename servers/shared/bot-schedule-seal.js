/**
 * The bot-cron SCHEDULE seal (S26 round 5, F11) — host-only.
 *
 * WHY. `schedules` lives in crow.db, which every contained bot can write. A due
 * `pipeline:botcron:<bot>` row makes the cron scheduler (`scripts/pi-bots/bot_scheduler.mjs`)
 * enqueue a SEALED bot job for the bot and goal it names, and the Schedule page's "Run now" can
 * run it as the owner's own turn. Without a seal on the schedule itself, a bot could write a row
 * and have the host launder it into a sealed job (for itself or for any other bot).
 *
 * WHAT IS SEALED. One keyed MAC (token-mac family `bot:schedule`) per schedule over the canonical
 * form of what the scheduler acts on: the schedule id, the target bot id (the task after
 * `pipeline:botcron:`), sha256 of the goal, deliver_to, the cron expression, escalate, the label
 * (it names the schedule in every bell and listing), the creator (`owner` — made by the owner's
 * own dashboard chat or the operator's own memory tools; `owner-approved` — content the owner
 * approved with `scripts/cli/bot-schedules.mjs --approve`), and a generation.
 *
 * WHAT ELSE THE ENTRY DECIDES (review round, I2). `next_run`, `last_run` and `enabled` in crow.db are
 * DISPLAY ONLY. The entry holds the sealed `enabled` (changed only by the owner's Schedule page
 * pause/resume, re-sealed through the gateway; an unsealed flip of the column changes nothing) and
 * the host-side `last_fire`: the cron fires a sealed routine only when its sealed cron has an
 * occurrence after `last_fire` (or after the seal time) and not after now, claimed under the file
 * lock (`claimBotScheduleFire`), so resetting `next_run` never adds a run.
 *
 * DELETES LEAVE A TOMBSTONE (M1): a deleted routine's entry becomes `{tomb: true}`, so a row re-inserted
 * at the same id never verifies, whatever it holds.
 *
 * WHERE THE SEAL LIVES. NOT in crow.db: `<secrets>/bot-schedule-seals.json` (beside the key, 0600,
 * never bound into a bot) holds `{v, next, live: {<id>: {g, creator, mac, at}}}`. So a bot can
 * neither copy a seal onto another row (the id is sealed), nor put back an old sealed version after
 * the owner changed it (the generation in the file moved on), nor plant a seal of its own.
 *
 * THE ERA (`<secrets>/bot-schedule-era.json`, the bot-def era reader). A row with no seal is:
 *   pre-era  → accepted (tests only, `tests/helpers/bot-schedule-pre-era.mjs`; creator unknown);
 *   converted → refused (skipped, one bell a day);
 *   anything else (absent, failed, unreadable) → HELD: neither run nor advanced.
 * The boot (`servers/gateway/boot/bot-schedule-mac.js`) never seals an existing row: a bot could
 * have written it. It lists them for the owner, who approves each with the CLI.
 *
 * Bot-loadable code reaches this module only through `servers/shared/bot-schedule-seam.js`, which
 * this module installs into on import.
 */
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, linkSync, openSync, readSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { macToken, tokenMacKeyPath, verifyMacValue } from "./token-mac.js";
import { canonicalJson, readBotDefEraState, writeBotDefEraState } from "./bot-def-mac.js";
import { ensureSecretsDir } from "./secrets-dir.js";
import { installBotScheduleSealImpl } from "./bot-schedule-seam.js";

/** The family domain of a bot-cron schedule's MAC. */
export const BOT_SCHEDULE_FAMILY = "bot:schedule";
/** A bot-cron schedule's task prefix (servers/shared/schedule-core.js has the same constant). */
export const BOTCRON_PREFIX = "pipeline:botcron:";
/** Who a seal says made the content. */
export const BOT_SCHEDULE_CREATORS = Object.freeze(["owner", "owner-approved"]);
export const BOT_SCHEDULE_ERA_FILENAME = "bot-schedule-era.json";
export const BOT_SCHEDULE_SEALS_FILENAME = "bot-schedule-seals.json";

const SEALS_VERSION = 1;
const SEALS_MAX_BYTES = 4 * 1024 * 1024;
const LOCK_STALE_MS = 30 * 1000;
const LOCK_SLEEP_MS = 5;
/** How long a writer may block waiting for the file lock (the gateway lowers it, M5). */
let lockBudgetMs = 2000;

/**
 * Bound the synchronous lock wait in this process. The gateway sets 200 ms at boot so a contended
 * seal write never stalls its event loop for long (it then fails with BOT_SCHEDULE_SEALS_LOCKED and
 * the caller reports it); the bot host and the CLI keep the 2 s default.
 */
export function setBotScheduleLockBudget(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n >= LOCK_SLEEP_MS) lockBudgetMs = Math.min(n, 10_000);
  return lockBudgetMs;
}

/** A coded failure of the seals FILE (never of a schedule). */
export class BotScheduleSealError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BotScheduleSealError";
    this.code = code;
  }
}

const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");

// ─── what the scheduler acts on ────────────────────────────────────────────

/**
 * The fields of one `schedules` row the scheduler and "Run now" act on, read exactly as they do
 * (bot id = the task after the prefix, untrimmed; the spec = JSON.parse(description)).
 * @returns {{id: number|null, bot_id: string|null, goal: string|null, deliver_to: any,
 *            cron: string|null, escalate: boolean, label: string|null}}
 */
export function botScheduleFields(row) {
  const id = Number(row?.id);
  const task = typeof row?.task === "string" ? row.task : "";
  let spec = {};
  try {
    const parsed = JSON.parse(typeof row?.description === "string" ? row.description : "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) spec = parsed;
  } catch { spec = {}; }
  return {
    id: Number.isSafeInteger(id) && id > 0 ? id : null,
    bot_id: task.startsWith(BOTCRON_PREFIX) ? task.slice(BOTCRON_PREFIX.length) : null,
    goal: typeof spec.goal === "string" ? spec.goal : null,
    deliver_to: spec.deliver_to === undefined ? null : spec.deliver_to,
    cron: typeof row?.cron_expression === "string" ? row.cron_expression : null,
    escalate: !!spec.escalate,
    label: typeof spec.label === "string" ? spec.label : null,
  };
}

function contentOf(f) {
  return {
    id: f.id, bot_id: f.bot_id, goal_sha256: f.goal === null ? null : sha256Hex(f.goal),
    deliver_to: f.deliver_to, cron: f.cron, escalate: f.escalate, label: f.label,
  };
}

/** The row's own enabled column as a boolean (what an approval or a first seal takes over). */
export function rowEnabled(row) {
  return row?.enabled === undefined || row?.enabled === null ? true : Number(row.enabled) !== 0;
}

/** The canonical MAC input. `enabled` is the SEALED value, never the row's column. */
export function canonicalBotSchedule(row, { creator, generation, enabled }) {
  return canonicalJson({ v: 2, ...contentOf(botScheduleFields(row)), enabled: enabled === true, creator, generation });
}

/**
 * The owner's approval digest: 32 hex (128 bits) over the content alone (no creator, no
 * generation), so the CLI's detailed `--show <id>` view, which prints EVERY field it covers, and
 * `--approve` agree on exactly what the owner read.
 */
export function botScheduleDigest(row) {
  return sha256Hex(canonicalJson({ v: "bot-schedule-v2", ...contentOf(botScheduleFields(row)), enabled: rowEnabled(row) })).slice(0, 32);
}

// ─── paths and the era ─────────────────────────────────────────────────────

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

export function botScheduleSealsPath(opts = {}) {
  return opts.sealsPath || join(secretsDirOf(opts), BOT_SCHEDULE_SEALS_FILENAME);
}

export function botScheduleEraStatePath(opts = {}) {
  return opts.eraStatePath || join(secretsDirOf(opts), BOT_SCHEDULE_ERA_FILENAME);
}

/** `{state: "absent"|"unreadable"|"converted"|"failed"|"skipped"|"pre-era"}`. */
export function readBotScheduleEraState(opts = {}) {
  let path;
  try { path = botScheduleEraStatePath(opts); } catch { return { state: "unreadable" }; }
  return readBotDefEraState({ ...keyLocation(opts), eraStatePath: path });
}

/** Record the era (atomic, 0600). "converted" is final. */
export function writeBotScheduleEraState(state, meta = {}, opts = {}) {
  return writeBotDefEraState(state, meta, { ...keyLocation(opts), eraStatePath: botScheduleEraStatePath(opts) });
}

// ─── the seals file ────────────────────────────────────────────────────────

const isoOrNull = (v) => (typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);

function cleanEntry(e) {
  if (e?.tomb === true) return { tomb: true, at: isoOrNull(e?.at) };
  const g = Number(e?.g);
  if (!Number.isSafeInteger(g) || g < 1) return null;
  if (!BOT_SCHEDULE_CREATORS.includes(e?.creator)) return null;
  if (typeof e?.mac !== "string" || e.mac.length > 256) return null;
  if (typeof e?.enabled !== "boolean") return null;
  return { g, creator: e.creator, mac: e.mac, enabled: e.enabled, at: isoOrNull(e?.at), last_fire: isoOrNull(e?.last_fire) };
}

/**
 * Read the seals file, hardened (O_NOFOLLOW, judged from the open fd: a regular file, this user's,
 * no group/other bits, size-capped). Missing is empty; anything unsafe or unparseable is reported,
 * never read as empty.
 */
export function readBotScheduleSeals(opts = {}) {
  const path = botScheduleSealsPath(opts);
  const empty = { path, exists: false, unsafe: false, corrupt: false, next: 0, live: {} };
  let raw;
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!st.isFile() || st.size > SEALS_MAX_BYTES || (st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid)) {
      return { ...empty, exists: true, unsafe: true };
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    raw = buf.subarray(0, off).toString("utf8");
  } catch (err) {
    if (err.code === "ENOENT") return empty;
    if (err.code === "ELOOP" || err.code === "EMLINK") return { ...empty, exists: true, unsafe: true };
    return { ...empty, exists: true, unsafe: true, error: err.code || "read" };
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
  let j;
  try { j = JSON.parse(raw); } catch { return { ...empty, exists: true, corrupt: true }; }
  const next = Number(j?.next);
  const live = j?.live;
  if (!j || typeof j !== "object" || !Number.isSafeInteger(next) || next < 0 || !live || typeof live !== "object" || Array.isArray(live)) {
    return { ...empty, exists: true, corrupt: true };
  }
  const out = {};
  for (const [id, entry] of Object.entries(live)) {
    const e = cleanEntry(entry);
    if (e && /^[1-9][0-9]{0,15}$/.test(id)) out[id] = e;
  }
  return { path, exists: true, unsafe: false, corrupt: false, next, live: out };
}

function writeSeals(path, next, live) {
  ensureSecretsDir(dirname(path));
  const body = { v: SEALS_VERSION, next, live, updated_at: new Date().toISOString() };
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(body) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dirname(path), "r");
    fsyncSync(dfd);
    closeSync(dfd);
  } catch { /* best effort */ }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function takeOverStaleLock(lockPath) {
  let stale;
  try { stale = lstatSync(lockPath); } catch { return false; }
  if (!stale.isFile() || Date.now() - stale.mtimeMs <= LOCK_STALE_MS) return false;
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString("hex")}`;
  try { renameSync(lockPath, aside); } catch { return false; }
  let moved;
  try { moved = lstatSync(aside); } catch { return false; }
  if (moved.ino !== stale.ino || moved.dev !== stale.dev) {
    try { linkSync(aside, lockPath); } catch { /* superseded */ }
    try { unlinkSync(aside); } catch { /* gone */ }
    return false;
  }
  try { unlinkSync(aside); } catch { /* the O_EXCL retry decides */ }
  return true;
}

/** Read-modify-write under `<file>.lock` (O_EXCL). A corrupt or unsafe file is never written. */
function lockedUpdate(opts, mutate) {
  const path = botScheduleSealsPath(opts);
  const lockPath = `${path}.lock`;
  ensureSecretsDir(dirname(path));
  let fd = null;
  const deadline = Date.now() + (Number.isFinite(opts.lockBudgetMs) ? opts.lockBudgetMs : lockBudgetMs);
  for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (takeOverStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) break;
      sleepSync(LOCK_SLEEP_MS);
    }
  }
  if (fd === null) throw new BotScheduleSealError("BOT_SCHEDULE_SEALS_LOCKED", "the bot schedule seals file is locked by another process");
  try {
    const st = readBotScheduleSeals(opts);
    if (st.unsafe || st.corrupt) {
      throw new BotScheduleSealError("BOT_SCHEDULE_SEALS_CORRUPT", `the bot schedule seals file ${path} is ${st.unsafe ? "not a private regular file" : "corrupt"}; left untouched`);
    }
    const live = { ...st.live };
    const res = mutate({ st, live });
    if (res && res.write === false) return res.value;
    writeSeals(path, res?.next ?? st.next, live);
    return res?.value;
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(lockPath); } catch { /* gone */ }
  }
}

// ─── the RUN lock: one routine run is decided and queued at a time ─────────

/** `<secrets>/bot-schedule-run.lock`: held around a coalescing check and its job INSERT. */
export function botScheduleRunLockPath(opts = {}) {
  return join(secretsDirOf(opts), "bot-schedule-run.lock");
}

function tryRunLock(lockPath) {
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try { writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })); } catch { /* the file IS the lock */ }
    return fd;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    return takeOverStaleLock(lockPath) ? tryRunLock(lockPath) : null;
  }
}

function releaseRunLock(lockPath, fd) {
  try { closeSync(fd); } catch { /* closed */ }
  try { unlinkSync(lockPath); } catch { /* gone */ }
}

/**
 * Run `fn` (synchronous) holding the run lock: the cron's busy check + claim + INSERT (round 8).
 * @returns {boolean} false when the lock could not be taken within the budget (fn did not run);
 *   an error thrown by fn is re-thrown after the lock is released.
 */
export function withScheduleRunLockSync(fn, { budgetMs = lockBudgetMs, ...opts } = {}) {
  const lockPath = botScheduleRunLockPath(opts);
  ensureSecretsDir(dirname(lockPath));
  const deadline = Date.now() + budgetMs;
  let fd = tryRunLock(lockPath);
  while (fd === null && Date.now() < deadline) {
    sleepSync(LOCK_SLEEP_MS);
    fd = tryRunLock(lockPath);
  }
  if (fd === null) return false;
  try { fn(); } finally { releaseRunLock(lockPath, fd); }
  return true;
}

/**
 * The async form for the gateway's Run now: waits without blocking the event loop (up to 2 s),
 * then holds the lock across `fn`'s awaited check + INSERT.
 * @returns {Promise<{locked: false} | {locked: true, value: any}>}
 */
export async function withScheduleRunLock(fn, { budgetMs = 2000, ...opts } = {}) {
  const lockPath = botScheduleRunLockPath(opts);
  ensureSecretsDir(dirname(lockPath));
  const deadline = Date.now() + budgetMs;
  let fd = tryRunLock(lockPath);
  while (fd === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
    fd = tryRunLock(lockPath);
  }
  if (fd === null) return { locked: false };
  try { return { locked: true, value: await fn() }; } finally { releaseRunLock(lockPath, fd); }
}

// ─── seal / verify ─────────────────────────────────────────────────────────

/**
 * Seal one schedule row AS IT STANDS (owner-side writers only: the owner's dashboard chat, the
 * operator's memory tools, the owner CLI). A row that is not a well-formed bot routine is refused.
 * The row's later content must match exactly, or it no longer verifies.
 * @returns {{generation: number, creator: string}}
 */
export function sealBotSchedule(row, { creator, enabled, ...opts } = {}) {
  if (!BOT_SCHEDULE_CREATORS.includes(creator)) throw new TypeError(`unknown bot schedule creator ${String(creator)}`);
  const f = botScheduleFields(row);
  if (f.id === null || !f.bot_id || f.goal === null || !f.cron) {
    throw new BotScheduleSealError("BOT_SCHEDULE_NOT_SEALABLE", "only a bot routine with a bot, a goal and a cron expression can be sealed");
  }
  const on = typeof enabled === "boolean" ? enabled : rowEnabled(row);
  return lockedUpdate(opts, ({ st, live }) => {
    const prev = live[String(f.id)];
    const generation = st.next + 1;
    const now = new Date().toISOString();
    const mac = macToken(BOT_SCHEDULE_FAMILY, canonicalBotSchedule(row, { creator, generation, enabled: on }), keyLocation(opts));
    // An edit keeps the routine's fire history (no immediate extra run); a new seal starts from now.
    const lastFire = prev && !prev.tomb && prev.enabled && on ? prev.last_fire : null;
    live[String(f.id)] = { g: generation, creator, mac, enabled: on, at: now, ...(lastFire ? { last_fire: lastFire } : {}) };
    return { next: generation, value: { generation, creator, enabled: on } };
  });
}

/**
 * Pause or resume a routine that VERIFIES now (the owner's Schedule page, through the gateway):
 * re-sealed with the same creator and content, the new `enabled`, and (on resume) a fire history
 * starting now, so a resume never runs a missed occurrence.
 * @returns {{ok: true, enabled: boolean} | {ok: false, reason: string}}
 */
export function setBotScheduleEnabled(row, enabled, opts = {}) {
  const v = verifyBotSchedule(row, opts);
  if (!v.ok || v.legacy) return { ok: false, reason: v.ok ? "unsealed" : v.reason };
  const f = botScheduleFields(row);
  return lockedUpdate(opts, ({ st, live }) => {
    const cur = live[String(f.id)];
    if (!cur || cur.tomb || cur.g !== v.generation) return { write: false, value: { ok: false, reason: "changed" } };
    const generation = st.next + 1;
    const on = enabled === true;
    const mac = macToken(BOT_SCHEDULE_FAMILY, canonicalBotSchedule(row, { creator: cur.creator, generation, enabled: on }), keyLocation(opts));
    const now = new Date().toISOString();
    live[String(f.id)] = { g: generation, creator: cur.creator, mac, enabled: on, at: now, ...(on ? { last_fire: now } : {}) };
    return { next: generation, value: { ok: true, enabled: on } };
  });
}

/**
 * Claim one cron fire of a verified routine, atomically under the file lock: true only when the
 * entry is still generation `generation`, enabled, and `isDue(baseline)` says the sealed cron has an
 * occurrence after `baseline` (its last fire, else its seal time) and not after now; then
 * `last_fire` = `nowIso`. Two schedulers can never both claim the same occurrence.
 */
export function claimBotScheduleFire(id, { generation, nowIso, isDue }, opts = {}) {
  const key = String(Number(id));
  return lockedUpdate(opts, ({ live }) => {
    const cur = live[key];
    if (!cur || cur.tomb || cur.g !== generation || !cur.enabled) return { write: false, value: false };
    const baseline = cur.last_fire || cur.at;
    if (!baseline || !isDue(baseline)) return { write: false, value: false };
    live[key] = { ...cur, last_fire: nowIso };
    return { value: true };
  });
}

/** Test and ops seam: set a sealed routine's host-side last fire time. */
export function setBotScheduleLastFire(id, iso, opts = {}) {
  const key = String(Number(id));
  return lockedUpdate(opts, ({ live }) => {
    const cur = live[key];
    if (!cur || cur.tomb) return { write: false, value: false };
    live[key] = { ...cur, last_fire: iso, at: cur.at && cur.at < iso ? cur.at : iso };
    return { value: true };
  });
}

/** The lock wait a tombstone may take, even in the gateway (a delete must not fail on a short wait). */
export const TOMBSTONE_LOCK_BUDGET_MS = 2000;

/**
 * A deleted schedule's seal becomes a TOMBSTONE: a row re-inserted at that id never verifies.
 * Callers write it BEFORE they delete the row and abort the delete when this throws (a tombstone
 * for a row that then stays only stops that routine, the safe direction). Returns true once the id
 * is tombstoned (already or now). Throws BOT_SCHEDULE_SEALS_LOCKED / _CORRUPT, or a write error.
 */
export function unsealBotSchedule(id, opts = {}) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) throw new TypeError("a schedule id is a positive integer");
  const key = String(n);
  return lockedUpdate({ lockBudgetMs: TOMBSTONE_LOCK_BUDGET_MS, ...opts }, ({ live }) => {
    if (live[key]?.tomb) return { write: false, value: true };
    live[key] = { tomb: true, at: new Date().toISOString() };
    return { value: true };
  });
}

/**
 * Turn every live seal whose schedule row is gone (a bot's raw delete, or a delete where no seal was
 * installed) into a tombstone. Tombstones are kept. Writes nothing when there is nothing to change.
 * @returns {number[]} the ids tombstoned
 */
export function pruneBotScheduleSeals(existingIds, opts = {}) {
  const keep = new Set([...(existingIds || [])].map((v) => String(Number(v))));
  const st = readBotScheduleSeals(opts);
  if (st.unsafe || st.corrupt || !st.exists) return [];
  const gone = (live) => Object.keys(live).filter((id) => !keep.has(id) && !live[id].tomb);
  if (!gone(st.live).length) return [];
  return lockedUpdate(opts, ({ live }) => {
    const ids = gone(live);
    const at = new Date().toISOString();
    for (const id of ids) live[id] = { tomb: true, at };
    return ids.length ? { value: ids.map(Number) } : { write: false, value: [] };
  });
}

/**
 * Verify one schedule row.
 * @returns {{ok: true, creator: string|null, generation?: number, enabled?: boolean, legacy?: true}
 *          | {ok: false, reason: string, hold?: true}}
 *   `hold`: neither run nor advanced (the era is not settled, or the seals file or key cannot be
 *   read). Otherwise a refusal: the schedule is skipped.
 */
export function verifyBotSchedule(row, opts = {}) {
  const f = botScheduleFields(row);
  if (f.id === null) return { ok: false, reason: "row" };
  const seals = readBotScheduleSeals(opts);
  if (seals.unsafe || seals.corrupt) return { ok: false, hold: true, reason: "seals-file" };
  const entry = seals.live[String(f.id)];
  if (entry?.tomb) return { ok: false, reason: "deleted" };
  if (entry) {
    let canonical;
    try { canonical = canonicalBotSchedule(row, { creator: entry.creator, generation: entry.g, enabled: entry.enabled }); } catch { return { ok: false, reason: "content" }; }
    const v = verifyMacValue(BOT_SCHEDULE_FAMILY, canonical, entry.mac, keyLocation(opts));
    if (v.ok) return { ok: true, creator: entry.creator, generation: entry.g, enabled: entry.enabled, lastFire: entry.last_fire || null, sealedAt: entry.at };
    if (v.reason) return { ok: false, hold: true, reason: "key" };
    return { ok: false, reason: "mismatch" };
  }
  const era = readBotScheduleEraState(opts).state;
  if (era === "pre-era") return { ok: true, creator: null, legacy: true };
  if (era === "converted") return { ok: false, reason: "unsealed" };
  return { ok: false, hold: true, reason: `era-${era}` };
}

/** (Re)install this module into the import-free seam. Done once on import. */
export function installBotScheduleSeal() {
  installBotScheduleSealImpl({
    verify: (row) => verifyBotSchedule(row),
    seal: (row, o) => sealBotSchedule(row, { creator: o?.creator, ...(typeof o?.enabled === "boolean" ? { enabled: o.enabled } : {}) }),
    unseal: (id) => unsealBotSchedule(id),
    prune: (ids) => pruneBotScheduleSeals(ids),
    fire: (id, o) => claimBotScheduleFire(id, o),
    runLocked: (fn) => withScheduleRunLockSync(fn),
  });
}
installBotScheduleSeal();
