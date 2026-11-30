/**
 * Reminder action tokens: the single-use tokens behind the **Done** / **Stop reminding** buttons on a
 * reminder's ntfy message (#72 a), and the short-lived **Undo** token a Stop answers with.
 *
 * GATEWAY ONLY. This module is minted from the gateway scheduler (`deliverReminder`) and read by the
 * gateway route `routes/reminder-actions.js`. It is never imported by `servers/shared/notifications.js`
 * (the memory server, a bot-reachable process, loads that file too) and it is on the bot-seed import
 * guard's GUARDED_MODULES list, so no bot entry can reach it.
 *
 * WHAT A TOKEN CAN DO (the threat model in the private engineering notes): whoever can read the ntfy
 * topic can read the message, so a token is worth at most ONE of: pause that one reminder's schedule,
 * or dismiss that one notification, once, before it expires at min(fired + 6 h, the next firing), and
 * only while the reminder is unchanged (its digest: task, cron and zone). Nothing else.
 *
 * THE STORE: `<CROW_HOME>/secrets/reminder-action-tokens.json`. The directory must be a real directory
 * this user owns with no group/other bits (it is created 0700 when missing, never repaired); the file
 * is opened `O_NOFOLLOW`, must be a regular file this user owns with no group/other bits, and is
 * replaced by temp file + rename. Only `sha256(token)` is stored; the raw token is never written or
 * logged. Every write prunes (expired, or used more than an hour ago) and caps the store at 200 entries
 * (oldest dropped).
 *
 * ONE MUTEX: the gateway is one process, so a module-level promise chain serialises every
 * read-modify-write (mint, claim, prune). A claim marks the entry used and writes the file BEFORE it
 * returns, so two concurrent presses act exactly once, and a mint that races a claim can never write
 * back a stale copy of the entry.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, rmSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { resolveCrowHome } from "../shared/crow-home.js";
import { ONCE, scheduleKind } from "../shared/schedule-core.js";
import { t } from "./dashboard/shared/i18n.js";

export const TOKEN_FILE = "reminder-action-tokens.json";
export const MAX_ENTRIES = 200;
/** An action token lives at most this long (then the schedule's next firing, if sooner). */
export const ACTION_TTL_MS = 6 * 60 * 60 * 1000;
/** An undo token lives this long. */
export const UNDO_TTL_MS = 10 * 60 * 1000;
/** A used entry is kept this long (so a replay still finds it used), then pruned. */
const USED_KEEP_MS = 60 * 60 * 1000;
const MAX_FILE_BYTES = 256 * 1024;

/** A token on the wire: 32 random bytes, base64url, 43 characters. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const ACTION_VERBS = Object.freeze(["done", "stop"]);
const UNDO_VERBS = Object.freeze(["resume"]);

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

/** The digest of a schedule as fired: what the owner set (text, timing, zone). `tz` follows
 *  schedule-actions.js `rowOf`: the column when it exists, else NULL. */
export function scheduleDigest(row) {
  return sha256(JSON.stringify([row?.task ?? null, row?.cron_expression ?? null, row?.tz ?? null]));
}

/* ───────────────────────────── the file ───────────────────────────── */

function storeDir(env) {
  return join(resolveCrowHome(env), "secrets");
}

export function tokenStorePath(env = process.env) {
  return join(storeDir(env), TOKEN_FILE);
}

const ownedByMe = (st) => typeof process.getuid !== "function" || Number(st.uid) === process.getuid();

/** The secrets directory, checked (created 0700 when missing). Throws when it is not safe. */
function checkedDir(env) {
  const dir = storeDir(env);
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("the secrets directory is not a real directory");
  if (!ownedByMe(st)) throw new Error("the secrets directory is not this user's");
  if ((Number(st.mode) & 0o077) !== 0) throw new Error("the secrets directory is open to other users");
  return dir;
}

/** The stored entries ([] when there is no file yet). Throws on an unsafe file. */
function readEntries(env) {
  checkedDir(env);
  const path = tokenStorePath(env);
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK || 0));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw new Error(`the token store could not be opened (${err?.code || "error"})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("the token store is not a regular file");
    if (!ownedByMe(st)) throw new Error("the token store is not this user's");
    if ((Number(st.mode) & 0o077) !== 0) throw new Error("the token store is open to other users");
    if (st.size > MAX_FILE_BYTES) throw new Error("the token store is too large");
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n <= 0) break;
      off += n;
    }
    let parsed;
    try { parsed = JSON.parse(buf.subarray(0, off).toString("utf8")); } catch { return []; }
    const list = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return list.filter((e) => e && typeof e === "object" && typeof e.hash === "string");
  } finally {
    closeSync(fd);
  }
}

/** Replace the store: a 0600 temp file in the same directory, then rename. */
function writeEntries(entries, env) {
  const dir = checkedDir(env);
  const tmp = join(dir, `.${TOKEN_FILE}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const data = Buffer.from(JSON.stringify({ version: 1, entries }) + "\n", "utf8");
  let fd;
  try {
    fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, tokenStorePath(env));
  } catch (err) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* closed */ } }
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Drop expired entries and entries used more than an hour ago; keep the newest MAX_ENTRIES. */
function pruned(entries, now) {
  const kept = entries.filter((e) => {
    if (!(Number(e.expires_at) > now)) return false;
    if (e.used_at != null && now - Number(e.used_at) > USED_KEEP_MS) return false;
    return true;
  });
  kept.sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
  return kept.length > MAX_ENTRIES ? kept.slice(kept.length - MAX_ENTRIES) : kept;
}

/* ───────────────────────────── the mutex ───────────────────────────── */

let chain = Promise.resolve();
/** Run `fn` alone: every read-modify-write of the store goes through here. */
function locked(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => undefined, () => undefined);
  return run;
}

/* ───────────────────────────── the API ───────────────────────────── */

async function mint({ kind, verbs, notificationId = null, scheduleId, digest, expiresAt, now = Date.now(), env = process.env }) {
  const token = randomBytes(32).toString("base64url");
  const entry = {
    hash: sha256(token),
    kind,
    verbs: [...verbs],
    notification_id: notificationId == null ? null : Number(notificationId),
    schedule_id: Number(scheduleId),
    digest: String(digest),
    created_at: now,
    expires_at: Number(expiresAt),
    used_at: null,
  };
  try {
    await locked(() => {
      const entries = pruned(readEntries(env), now);
      entries.push(entry);
      writeEntries(pruned(entries, now), env);
    });
    return token;
  } catch (err) {
    console.warn(`[reminder-action] no token minted: ${err?.message || err}`);
    return null;
  }
}

/**
 * An action token for one fired reminder notification. `verbs` is `["done","stop"]` (recurring) or
 * `["done"]` (one-off). → the raw token, or null when the store could not be written.
 */
export function mintActionToken({ notificationId, scheduleId, digest, verbs, expiresAt, now, env }) {
  const allowed = (Array.isArray(verbs) ? verbs : []).filter((v) => ACTION_VERBS.includes(v));
  if (!allowed.length || notificationId == null) return Promise.resolve(null);
  return mint({ kind: "action", verbs: allowed, notificationId, scheduleId, digest, expiresAt, now, env });
}

/** An undo token (resume only, 10 minutes) after a Stop. → the raw token, or null. */
export function mintUndoToken({ scheduleId, digest, now = Date.now(), env }) {
  return mint({ kind: "undo", verbs: UNDO_VERBS, scheduleId, digest, expiresAt: now + UNDO_TTL_MS, now, env });
}

/**
 * Claim a token for `verb`: inside the mutex, find it, check it is unused, unexpired and carries this
 * verb (and the kind the verb needs), mark it used and write the store. → a copy of the entry, or null
 * (unknown, malformed, expired, used, wrong verb or kind, or the store could not be read or written).
 * A token presented for the wrong verb is NOT used up.
 */
export async function claimToken({ token, verb, now = Date.now(), env = process.env }) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
  const wantKind = UNDO_VERBS.includes(verb) ? "undo" : ACTION_VERBS.includes(verb) ? "action" : null;
  if (!wantKind) return null;
  const hash = sha256(token);
  try {
    return await locked(() => {
      const entries = readEntries(env);
      const entry = entries.find((e) => e.hash === hash);
      if (!entry) return null;
      if (entry.used_at != null) return null;
      if (!(Number(entry.expires_at) > now)) return null;
      if (entry.kind !== wantKind) return null;
      if (!Array.isArray(entry.verbs) || !entry.verbs.includes(verb)) return null;
      entry.used_at = now;
      writeEntries(pruned(entries, now), env);
      return { ...entry, verbs: [...entry.verbs] };
    });
  } catch (err) {
    console.warn(`[reminder-action] claim refused: ${err?.message || err}`);
    return null;
  }
}

/** Prune the store now. → the number of entries kept, or null on a failure. */
export async function prune({ now = Date.now(), env = process.env } = {}) {
  try {
    return await locked(() => {
      const entries = pruned(readEntries(env), now);
      writeEntries(entries, env);
      return entries.length;
    });
  } catch (err) {
    console.warn(`[reminder-action] prune failed: ${err?.message || err}`);
    return null;
  }
}

/* ─────────────────────── where the buttons point ─────────────────────── */

function originOf(raw) {
  try { return new URL(String(raw).trim()).origin; } catch { return null; }
}

/**
 * The base the buttons' URLs are built on: `CROW_DASHBOARD_URL`, only when it is an https URL with a
 * host (the tailnet Serve address). Never `crow_instances.gateway_url` (bot-writable) and never
 * `CROW_GATEWAY_URL` (on a Tailscale install that is the Funnel origin, which refuses this path).
 * "" — no buttons — when it is unset, not https, or `NTFY_CLICK_BASE_URL` names another origin (a
 * satellite publishing for its home instance, where these tokens do not exist).
 */
export function actionBase(env = process.env) {
  const raw = String(env?.CROW_DASHBOARD_URL ?? "").trim();
  if (!raw) return "";
  let u;
  try { u = new URL(raw); } catch { return ""; }
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return "";
  const click = String(env?.NTFY_CLICK_BASE_URL ?? "").trim();
  if (click && originOf(click) !== u.origin) return "";
  return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
}

/**
 * The ntfy `actions` for one fired reminder, or null (no base, not a reminder, the store could not be
 * written, or the token would already be expired). Mints ONE action token for the notification row
 * `notificationId`; `nextRun` is the schedule's NEW next firing (null for a one-off).
 */
export async function buildReminderActions({ schedule, notificationId, nextRun = null, lang = "en", now = Date.now(), env = process.env }) {
  const base = actionBase(env);
  if (!base || !schedule || notificationId == null) return null;
  if (scheduleKind(schedule.task) !== "reminder") return null;
  const recurring = schedule.cron_expression !== ONCE;
  const verbs = recurring ? ["done", "stop"] : ["done"];
  let expiresAt = now + ACTION_TTL_MS;
  const next = recurring && nextRun ? Date.parse(nextRun) : NaN;
  if (Number.isFinite(next)) expiresAt = Math.min(expiresAt, next);
  if (!(expiresAt > now)) return null;
  const token = await mintActionToken({
    notificationId, scheduleId: schedule.id, digest: scheduleDigest(schedule), verbs, expiresAt, now, env,
  });
  if (!token) return null;
  const body = JSON.stringify({ token });
  const label = { done: t("notif.reminderDone", lang), stop: t("notif.reminderStop", lang) };
  return verbs.map((verb) => ({
    action: "http",
    label: label[verb],
    url: `${base}/reminder-action/${verb}`,
    method: "POST",
    headers: { "X-Crow-Action": "1", "Content-Type": "application/json" },
    body,
    clear: true,
  }));
}

/** Tests only: forget the mutex chain (a new chain, nothing pending). */
export function _resetForTest() { chain = Promise.resolve(); }
