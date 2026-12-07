/**
 * The live-tap ledger: the one tap each draft may still deliver, kept OUTSIDE crow.db and keyed by the
 * draft id the owner's code passes, never by a value read from the row.
 *
 * Why: the tap seal (drafts/seal.js) is a tamper check over the row, and every exit from holding/scheduled
 * nulls the seal columns. But crow.db is writable by a contained bot. A bot that copied a live row's seal
 * columns (and its head) could write them back after the person undid, cancelled, edited or sent, and the
 * next tick would deliver the revived row. The seal cannot tell a revived row from a live one, and anything
 * the row says (its tap id, its time, its state) is the attacker's to choose.
 *
 * So the trusted record is an ALLOW-LIST written only by this Crow:
 *  - arm:     entering holding/scheduled writes <dir>/<draft id>.<tap id> = {tapId, action, when, at},
 *             atomically (temp file, fsync, rename), before the UPDATE. When the UPDATE happens, every
 *             other entry of the draft ends (settleArm); when it does not, only this call's own entry
 *             goes (dropArm), so a double tap leaves the winner's tap whole. The values come from the
 *             owner route's own call.
 *  - consume: `deliver` takes exactly <draft id>.<the row's tap id> with one atomic rename before the
 *             claim, then requires its action and time to equal the row's. Two deliveries: one rename
 *             wins. Nothing is ever put back: a re-arm writes a different name, so a take can never
 *             race a revoke into reviving an ended tap.
 *  - revoke:  every move of a draft that does not enter a tap state (undo, cancel, discard, failPending,
 *             missed, any other) and every edit by the person ends EVERY entry of that draft id, BEFORE the
 *             UPDATE, with no rollback. Nothing about the row decides whether it runs: its state is the
 *             bot's to write, so a revoke that asked "is the row in a tap state?" could be steered away.
 * A row with no armed entry never delivers. A revoke that cannot remove its entry remembers the draft id in
 * this process, and `deliver` refuses it.
 *
 * WHERE: <CROW_HOME>/secrets/mail-tap-live (0700, entries 0600), beside the keychain key the seal is made
 * under; a contained bot never gets <CROW_HOME>/secrets bound. Two Crows on one crow.db verify seals with
 * one keychain key, so they share one CROW_HOME and this folder; a Crow with another key cannot verify the
 * seal at all. The default, non-contain pi tier leaves the filesystem writable; there the ledger is as safe
 * as the keychain key, no less.
 *
 * Draft ids and tap ids are checked against their exact shapes (`md-` + 16 hex; 32 hex) before either
 * becomes a path or is compared. Fail closed for sending: an unusable ledger refuses the tap and the
 * delivery. Never for undo or cancel: those always proceed.
 */
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { resolveCrowHome } from "../../../shared/crow-home.js";

export const DRAFT_ID_RE = /^md-[0-9a-f]{16}$/;
export const TAP_ID_RE = /^[0-9a-f]{32}$/;
export const TAP_ACTIONS = Object.freeze(["send", "schedule"]);

/** Draft ids whose revoke could not remove the entry: refused by `deliver` for this process's life. */
const unrevoked = new Set();
/** Per-draft count of revoke attempts in this process: a settle clears `unrevoked` only if none ran since its arm. */
const revokeSeq = new Map();
export const revokeEpoch = (draftId) => revokeSeq.get(draftId) ?? 0;

export class TapLedgerError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
  }
}

/** <CROW_HOME>/secrets/mail-tap-live */
export function tapLedgerDir(crowHome = resolveCrowHome()) {
  return join(crowHome, "secrets", "mail-tap-live");
}

const entryName = (draftId, tapId) => `${draftId}.${tapId}`;
const ENTRY_RE = /^(md-[0-9a-f]{16})\.([0-9a-f]{32})$/;

/** The entries of one draft in the folder (normally zero or one). */
function entriesOf(folder, draftId) {
  return readdirSync(folder).filter((name) => {
    const m = ENTRY_RE.exec(name);
    return m && m[1] === draftId;
  });
}

function requireDraftId(id) {
  if (typeof id !== "string" || !DRAFT_ID_RE.test(id)) throw new TapLedgerError("BAD_INPUT", "draft_id");
  return id;
}

/** A real folder, or nothing (ENOENT); a symlink or a file in its place is refused. */
function checkFolder(path, { owned }) {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw new TapLedgerError("TAP_LEDGER", "cannot stat");
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new TapLedgerError("TAP_LEDGER", "not a folder");
  if (owned && typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new TapLedgerError("TAP_LEDGER", "not ours");
  }
  return true;
}

function ensureLedger(dir) {
  const secrets = join(dir, "..");
  if (!checkFolder(secrets, { owned: false })) {
    try { mkdirSync(secrets, { recursive: true, mode: 0o700 }); } catch { throw new TapLedgerError("TAP_LEDGER", "cannot create secrets"); }
    checkFolder(secrets, { owned: false });
  }
  if (!checkFolder(dir, { owned: true })) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (err) {
      if (err?.code !== "EEXIST") throw new TapLedgerError("TAP_LEDGER", "cannot create the ledger");
    }
    checkFolder(dir, { owned: true });
  }
  return dir;
}

/** The armed entry for a path, or null when there is none; throws TAP_LEDGER when it cannot be read. */
function readEntry(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new TapLedgerError("TAP_LEDGER", "cannot stat entry");
  }
  if (!st.isFile()) return { bad: true, mtimeMs: st.mtimeMs };
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    if (typeof j.tapId !== "string" || !TAP_ID_RE.test(j.tapId) || !TAP_ACTIONS.includes(j.action)
      || !Number.isFinite(j.when)) {
      return { bad: true, mtimeMs: st.mtimeMs };
    }
    return { tapId: j.tapId, action: j.action, when: j.when, at: Number.isFinite(j.at) ? j.at : null, mtimeMs: st.mtimeMs };
  } catch {
    return { bad: true, mtimeMs: st.mtimeMs };
  }
}

/**
 * Arm the one tap a draft may deliver. Replaces any earlier entry for the draft.
 * @throws {TapLedgerError} BAD_INPUT for an unusable id, action or time; TAP_LEDGER when it cannot be written
 */
export function armTap(draftId, { tapId, action, when, now = Date.now(), dir } = {}) {
  requireDraftId(draftId);
  if (typeof tapId !== "string" || !TAP_ID_RE.test(tapId)) throw new TapLedgerError("BAD_INPUT", "tap_id");
  if (!TAP_ACTIONS.includes(action)) throw new TapLedgerError("BAD_INPUT", "tap_action");
  if (!Number.isFinite(when)) throw new TapLedgerError("BAD_INPUT", "when");
  const folder = ensureLedger(dir ?? tapLedgerDir());
  const name = entryName(draftId, tapId);
  const tmp = join(folder, `.${draftId}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ tapId, action, when, at: now }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(folder, name));
  } catch {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw new TapLedgerError("TAP_LEDGER", "cannot write the ledger");
  }
  return { ok: true };
}

/**
 * After the move into a tap state has happened: this tap is the draft's one live tap, so every other entry
 * of the draft ends. Never throws: a removal that fails is remembered like a failed revoke.
 */
export function settleArm(draftId, tapId, { dir, since } = {}) {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId)) return;
  const folder = dir ?? tapLedgerDir();
  const keep = entryName(draftId, tapId);
  try {
    for (const other of entriesOf(folder, draftId)) if (other !== keep) unlinkSync(join(folder, other));
    // every other entry is gone: a revoke that failed BEFORE this arm has nothing left to end, and must not
    // end this one. One that ran since the arm (an undo of this very tap) may have failed on it: keep it.
    if (since !== undefined && revokeEpoch(draftId) === since) unrevoked.delete(draftId);
  } catch {
    unrevoked.add(draftId);
    console.warn("[mail-drafts] tap_ledger_unavailable settle");
  }
}

/**
 * The move into a tap state did not happen: remove only this call's own entry (its name holds a fresh
 * random tap id only this call knows), leaving any tap a concurrent winner armed. Never throws.
 */
export function dropArm(draftId, tapId, { dir } = {}) {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId)) return;
  if (typeof tapId !== "string" || !TAP_ID_RE.test(tapId)) return;
  try { unlinkSync(join(dir ?? tapLedgerDir(), entryName(draftId, tapId))); } catch { /* gone already */ }
}

/**
 * Take the armed tap for a delivery: the row's tap must equal the armed one, then the entry is removed with
 * one atomic rename, so only one delivery ever wins it.
 * @returns {{ok: true}|{ok: false, reason: "not_live"|"mismatch"}}
 * @throws {TapLedgerError} TAP_LEDGER when the ledger cannot be read or changed
 */
export function consumeTap(draftId, { tapId, action, when, dir } = {}) {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId)) return { ok: false, reason: "not_live" };
  if (typeof tapId !== "string" || !TAP_ID_RE.test(tapId)) return { ok: false, reason: "not_live" };
  if (unrevoked.has(draftId)) return { ok: false, reason: "not_live" };
  const folder = dir ?? tapLedgerDir();
  if (!checkFolder(folder, { owned: true })) return { ok: false, reason: "not_live" };
  const taken = join(folder, `.${draftId}.${randomBytes(6).toString("hex")}.taken`);
  try {
    renameSync(join(folder, entryName(draftId, tapId)), taken);
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: false, reason: "not_live" };
    throw new TapLedgerError("TAP_LEDGER", "cannot take the entry");
  }
  // Taken, so it is gone for every other caller whatever happens next; the content must still agree.
  let took = null;
  try { took = readEntry(taken); } catch { /* unreadable: refused below */ }
  try { unlinkSync(taken); } catch { /* pruned later as a stray */ }
  const same = took && !took.bad && took.tapId === tapId && took.action === action && took.when === Number(when);
  return same ? { ok: true } : { ok: false, reason: "mismatch" };
}

/**
 * End every armed tap of a draft. Never throws: a removal that fails is remembered, `deliver` refuses the
 * draft for the rest of this process's life, and `retryRevokes` (run by the sweep) tries again.
 * @returns {boolean} whether an entry was removed (or remembered as revoked)
 */
export function revokeTap(draftId, { dir } = {}) {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId)) return false;
  revokeSeq.set(draftId, revokeEpoch(draftId) + 1);
  const folder = dir ?? tapLedgerDir();
  let removed = false;
  try {
    if (!checkFolder(folder, { owned: true })) return unrevoked.has(draftId);
    for (const name of entriesOf(folder, draftId)) {
      try { unlinkSync(join(folder, name)); removed = true; } catch (err) { if (err?.code !== "ENOENT") throw err; }
    }
    unrevoked.delete(draftId);
    return removed;
  } catch {
    unrevoked.add(draftId);
    console.warn("[mail-drafts] tap_ledger_unavailable revoke");
    return true;
  }
}

/** Retry every revoke that could not remove its entries. Never throws; answers how many are still pending. */
export function retryRevokes({ dir } = {}) {
  for (const draftId of [...unrevoked]) revokeTap(draftId, { dir });
  return unrevoked.size;
}

/** Is a tap armed for this draft (and not remembered as revoked)? For tests and status only. */
export function isTapLive(draftId, { dir } = {}) {
  if (typeof draftId !== "string" || !DRAFT_ID_RE.test(draftId) || unrevoked.has(draftId)) return false;
  try {
    const folder = dir ?? tapLedgerDir();
    return entriesOf(folder, draftId).some((name) => {
      const entry = readEntry(join(folder, name));
      return !!entry && !entry.bad;
    });
  } catch {
    return false;
  }
}

/**
 * Remove entries no seal can deliver any more, and stray temp files: this Crow's own record time (the
 * entry's `at`, or its mtime, whichever is later) plus `maxAheadMs` plus `graceMs` is past. Never reads a
 * time from crow.db. Never throws; answers how many entries it removed.
 */
export function pruneTapLedger({ now = Date.now(), graceMs, maxAheadMs, dir } = {}) {
  if (!Number.isFinite(graceMs) || !Number.isFinite(maxAheadMs)) return 0;
  const folder = dir ?? tapLedgerDir();
  let names;
  try {
    if (!checkFolder(folder, { owned: true })) return 0;
    names = readdirSync(folder);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const path = join(folder, name);
    try {
      const stray = name.startsWith(".");
      if (!stray && !ENTRY_RE.test(name)) continue;
      const entry = readEntry(path);
      if (!entry) continue;
      const recorded = Math.max(entry.at ?? -Infinity, entry.mtimeMs);
      const horizon = stray ? graceMs : maxAheadMs + graceMs;
      if (recorded + horizon < now) { unlinkSync(path); removed += 1; }
    } catch {
      // leave it
    }
  }
  return removed;
}

/** Test seam: forget the in-process revoked set. */
export function _resetTapLedgerForTests() {
  unrevoked.clear();
  revokeSeq.clear();
}
