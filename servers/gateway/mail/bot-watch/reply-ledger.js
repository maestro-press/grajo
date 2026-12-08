/**
 * #61 PR 2 prep: the bot-mail reply ledger, the exactly-once record a reply door CLAIMS before it sends.
 *
 * Why not crow.db: a contained bot can write crow.db. A "this Message-ID was answered" row there could be
 * deleted or reset by the bot, and the next tick would answer the same message again (and again). So
 * the record is a file under <CROW_HOME>/secrets/mail-bot-replied, beside the keychain; a contained bot
 * never gets <CROW_HOME>/secrets bound. The pattern is the mail tap ledger's (#212, drafts/tap-ledger.js):
 * an entry per key, written to a temp file, fsynced, then put in place in one atomic step, with the
 * folder refused when it is a symlink, not a directory, or another user's (`ensureOwnerStateDir`).
 *
 * It differs from the tap ledger in one way: a reply is CLAIM-ONCE, never armed and taken. The claim is
 * `link(temp, entry)`, which fails when the entry exists, so of any number of claims for one message
 * (threads or processes) exactly one wins, and the winner's entry is complete when it appears. Nothing
 * is ever removed for a retry: a send that failed stays answered (at most once, never twice). The door
 * records the outcome on the claim for status only.
 *
 * The key is sha256 over (account id, exact Message-ID): one real message in one mailbox gets one reply,
 * however many bots or +aliases watch that account (lane B's review of #244). The bot id, gateway address
 * and the server's INTERNALDATE are kept IN the entry as data. Never a crow.db row id; no mail text.
 * A reused Message-ID (a sender re-sending with the same id) is answered once only: by design.
 *
 * Prune: never before BOTH this Crow's own record time (the entry's `at`, or its mtime, whichever is
 * later) plus REPLY_LEDGER_KEEP_MS AND the message's server INTERNALDATE plus held-verify's age window,
 * future skew and a day have passed. So a message whose entry is pruned is one held-verify already
 * refuses as `too_old`, without leaning on held-verify's skew limit: a replay after the prune cannot
 * get through. Fail closed: an unusable ledger throws REPLY_LEDGER, and the door must then not send.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { resolveCrowHome } from "../../../shared/crow-home.js";
import { ensureOwnerStateDir } from "../../../shared/addon-state-dirs.js";
import { HELD_MAX_AGE_MS, HELD_FUTURE_SKEW_MS } from "./held-verify.js";
import { normalAddress } from "./gateway-def.js";

/** An entry is kept this long past its own record time (2 days + skew, plus a day of margin). */
export const REPLY_LEDGER_KEEP_MS = HELD_MAX_AGE_MS + HELD_FUTURE_SKEW_MS + 24 * 3600 * 1000;
/** A temp file older than this is a crashed write's leftover. */
const STRAY_GRACE_MS = 3600 * 1000;
export const REPLY_OUTCOMES = Object.freeze(["sent", "failed", "unknown"]);

const KEY_RE = /^[0-9a-f]{64}$/;
const MESSAGE_ID_RE = /^<[^<>\s]+>$/;

export class ReplyLedgerError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
  }
}

/** <CROW_HOME>/secrets/mail-bot-replied */
export function replyLedgerDir(crowHome = resolveCrowHome()) {
  return join(crowHome, "secrets", "mail-bot-replied");
}

function requireIds(v) {
  if (!v || typeof v !== "object") throw new ReplyLedgerError("BAD_INPUT", "ids");
  const { botId, accountId, messageId, internalDate } = v;
  if (typeof botId !== "string" || !botId || botId.length > 200) throw new ReplyLedgerError("BAD_INPUT", "bot_id");
  if (typeof accountId !== "string" || !accountId || accountId.length > 200) throw new ReplyLedgerError("BAD_INPUT", "account_id");
  const address = normalAddress(v.address);
  if (!address) throw new ReplyLedgerError("BAD_INPUT", "address");
  if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) throw new ReplyLedgerError("BAD_INPUT", "message_id");
  if (typeof internalDate !== "number" || !Number.isFinite(internalDate)) throw new ReplyLedgerError("BAD_INPUT", "internal_date");
  return { botId, accountId, address, messageId, internalDate };
}

/** The entry name for one answered message: sha256 hex over (account id, Message-ID). */
export function replyKey(v) {
  const ids = requireIds(v);
  return createHash("sha256").update(JSON.stringify([ids.accountId, ids.messageId])).digest("hex");
}

/** fsync a directory, so a new entry's name survives a crash (lane B M1). */
function fsyncDir(folder) {
  const fd = openSync(folder, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The ledger folder, made private if absent; throws REPLY_LEDGER when it cannot be trusted. */
function ensureLedger(dir) {
  const secrets = join(dir, "..");
  const parent = ensureOwnerStateDir(secrets);
  if (!parent.ok) throw new ReplyLedgerError("REPLY_LEDGER", `secrets ${parent.reason}`);
  const own = ensureOwnerStateDir(dir);
  if (!own.ok) throw new ReplyLedgerError("REPLY_LEDGER", `ledger ${own.reason}`);
  return dir;
}

/** Is `dir` a real, owned directory? false when absent; throws when it is something else. */
function existingLedger(dir) {
  let st;
  try { st = lstatSync(dir); } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw new ReplyLedgerError("REPLY_LEDGER", "cannot stat");
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ReplyLedgerError("REPLY_LEDGER", "not a folder");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new ReplyLedgerError("REPLY_LEDGER", "not ours");
  return true;
}

/** Write `body` to a fresh 0600 temp file in `folder`, fsynced. → its path */
function writeTemp(folder, body) {
  const tmp = join(folder, `.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return tmp;
}

/**
 * Claim the one reply a message may get. Call it BEFORE sending, after held-verify said ok.
 * @param {{botId: string, accountId: string, address: string, messageId: string}} verified
 * @returns {{ok: true, key: string} | {ok: false, reason: "already_answered"}}
 * @throws {ReplyLedgerError} BAD_INPUT for unusable ids; REPLY_LEDGER when the ledger cannot be used
 */
export function claimReply(verified, { now = Date.now(), dir } = {}) {
  const ids = requireIds(verified);
  const key = replyKey(ids);
  const folder = ensureLedger(dir ?? replyLedgerDir());
  let tmp;
  try {
    tmp = writeTemp(folder, JSON.stringify({ ...ids, at: now, outcome: null, outcomeAt: null }));
  } catch {
    throw new ReplyLedgerError("REPLY_LEDGER", "cannot write");
  }
  try {
    linkSync(tmp, join(folder, key));
    fsyncDir(folder);
    return { ok: true, key };
  } catch (err) {
    if (err?.code === "EEXIST") return { ok: false, reason: "already_answered" };
    throw new ReplyLedgerError("REPLY_LEDGER", "cannot claim");
  } finally {
    try { unlinkSync(tmp); } catch { /* pruned later as a stray */ }
  }
}

/**
 * Record what happened to a claimed reply (status only: it never frees the claim).
 * @returns {boolean} false when there is no claim for these ids
 * @throws {ReplyLedgerError} BAD_INPUT for an unknown outcome or ids; REPLY_LEDGER when it cannot be written
 */
export function recordReplyOutcome(verified, outcome, { now = Date.now(), dir } = {}) {
  const ids = requireIds(verified);
  if (!REPLY_OUTCOMES.includes(outcome)) throw new ReplyLedgerError("BAD_INPUT", "outcome");
  const folder = dir ?? replyLedgerDir();
  if (!existingLedger(folder)) return false;
  const entry = join(folder, replyKey(ids));
  let prior;
  try { prior = JSON.parse(readFileSync(entry, "utf8")); } catch (err) {
    if (err?.code === "ENOENT") return false;
    prior = { ...ids, at: null };
  }
  try {
    // The claimer's record stays as claimed (bot, address, dates); only the outcome is added.
    const kept = prior && typeof prior === "object" ? prior : {};
    const tmp = writeTemp(folder, JSON.stringify({
      ...ids,
      botId: typeof kept.botId === "string" ? kept.botId : ids.botId,
      address: typeof kept.address === "string" ? kept.address : ids.address,
      internalDate: Number.isFinite(kept.internalDate) ? kept.internalDate : ids.internalDate,
      at: Number.isFinite(kept.at) ? kept.at : null,
      outcome,
      outcomeAt: now,
    }));
    renameSync(tmp, entry);
  } catch {
    throw new ReplyLedgerError("REPLY_LEDGER", "cannot record");
  }
  return true;
}

/** Has this message been claimed? For status and tests; a door relies on claimReply, not on this. */
export function wasAnswered(verified, { dir } = {}) {
  const folder = dir ?? replyLedgerDir();
  try {
    if (!existingLedger(folder)) return false;
    lstatSync(join(folder, replyKey(verified)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove entries older than REPLY_LEDGER_KEEP_MS by this Crow's own record time, and stray temp files.
 * Never reads crow.db. Never throws; answers how many files it removed.
 */
export function pruneReplyLedger({ now = Date.now(), dir } = {}) {
  const folder = dir ?? replyLedgerDir();
  let names;
  try {
    if (!existingLedger(folder)) return 0;
    names = readdirSync(folder);
  } catch {
    return 0;
  }
  // A clock jumped far ahead makes every entry look stale at once. If no entry was recorded within the
  // keep horizon of `now`, `now` is not believed: prune nothing until a claim is recorded at that time.
  let newest = -Infinity;
  for (const name of names) {
    if (!KEY_RE.test(name)) continue;
    try {
      const st = lstatSync(join(folder, name));
      let at = -Infinity;
      try { const j = JSON.parse(readFileSync(join(folder, name), "utf8")); if (Number.isFinite(j.at)) at = j.at; } catch { /* mtime */ }
      newest = Math.max(newest, at, st.mtimeMs);
    } catch { /* skip */ }
  }
  if (newest !== -Infinity && now - newest > REPLY_LEDGER_KEEP_MS) return 0;
  let removed = 0;
  for (const name of names) {
    const path = join(folder, name);
    try {
      const stray = name.startsWith(".") && name.endsWith(".tmp");
      if (!stray && !KEY_RE.test(name)) continue;
      const st = lstatSync(path);
      if (!st.isFile()) continue;
      let at = -Infinity;
      let messageAt = -Infinity;
      if (!stray) {
        try {
          const j = JSON.parse(readFileSync(path, "utf8"));
          if (Number.isFinite(j.at)) at = j.at;
          if (Number.isFinite(j.internalDate)) messageAt = j.internalDate;
        } catch { /* mtime decides */ }
      }
      const recorded = Math.max(at, st.mtimeMs);
      const until = stray
        ? recorded + STRAY_GRACE_MS
        : Math.max(recorded + REPLY_LEDGER_KEEP_MS, messageAt + REPLY_LEDGER_KEEP_MS);
      if (until < now) { unlinkSync(path); removed += 1; }
    } catch {
      // leave it
    }
  }
  return removed;
}
