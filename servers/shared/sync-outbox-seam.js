/**
 * The sync-OUTBOX seal seam (F1 §2.3): the import-free way bot-loadable code reaches the one
 * `sync_outbox` writer, its verifier and the id allocator.
 *
 * A `sync_outbox` row is what the drain delivers to every paired peer as this instance's signed
 * change, and crow.db is bound read-write into every contained bot. So a row is SEALED: a keyed MAC
 * under `K_sync` (`servers/shared/sync-outbox-seal.js`) with its lifecycle in a host-side ledger. The
 * seal is host-only — it holds the derived key and writes the one INSERT — while `servers/shared/sync-emit.js`
 * (which the memory server, Ramble and every emit site load) must be able to ask it to write.
 *
 * So, exactly like `servers/shared/bot-job-seam.js` and `servers/shared/bot-def-seal.js`: the seal
 * module INSTALLS its implementation into this module when it is imported, and everybody else calls
 * through here.
 *
 * IMPORTS NODE BUILTINS AND ONE RESOLVER. This file sits on a bot's load path, so it must never drag
 * a key-holding module into a bot process: its only repo import is `servers/shared/crow-home.js`
 * (`resolveCrowHome`, the ONE place this instance's home is assembled — importing it is what keeps
 * the hardcoded `~/.crow` out of here), which itself imports node builtins only and holds no key.
 * The seal is reached through ONE non-literal dynamic import, and only after the derived-key probe
 * below passes, so a sandboxed process (no `secrets/`, no key) never even loads the key-holding code.
 * Both facts are pinned by `tests/sync-outbox-single-writer.test.js` and
 * `tests/sync-outbox-no-key.test.js`.
 *
 * ONE SLOT PER PROCESS: the slot lives on `globalThis` under a registered symbol, so an installed
 * bundle copy that resolved its own copy of this file still finds the installation.
 *
 * NOTHING INSTALLED → FAIL CLOSED: a write throws `SYNC_OUTBOX_SEAL_UNAVAILABLE` (no unsealed row is
 * ever written by this path), a verify answers `{ ok: false, hold: true }` (leave the row alone), and
 * `idInRange` answers false (nothing may be emitted).
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { resolveCrowHome } from "./crow-home.js";

/** Thrown by the writers in a process with no seal installed. */
export const SYNC_OUTBOX_SEAL_UNAVAILABLE = "SYNC_OUTBOX_SEAL_UNAVAILABLE";

/**
 * The five tables whose wire row carries an integer AUTOINCREMENT id into a peer's INSERT, so an
 * out-of-range id can poison a peer's sequence (F1 §2.4, N1/N5). They live HERE, in the import-free
 * seam, because the check that uses them is the drain's, the live emit's, the door's and "send
 * anyway"'s — and the live emit (`instance-sync.js`) is bot-reachable, so it may only import this
 * file. The seal re-exports them for its own callers.
 */
export const SYNC_ID_TABLES = Object.freeze([
  "memories", "research_notes", "shared_items", "relay_config", "glasses_note_sessions",
]);
/** S28's absolute outbound bound: no synced integer id above this ever leaves the box. */
export const SYNC_ID_ABSOLUTE_MAX = 2 ** 40;
/** The most a single write may move a table's high-water mark (N1). */
export const SYNC_ID_RANGE_STEP = 1000;

/** The derived key's size and name (the probe's contract; the seal reads the same file). */
const KEY_BYTES = 32;
const KEY_FILENAME = "sync-outbox.key";

const SLOT = Symbol.for("crow.sync-outbox-seal/1");
const IMPL_KEYS = [
  "insertSealed", "verify", "allocateId", "idInRange", "highWater", "setHighWater",
  "advanceHighWater", "keyId", "queueBlocked",
  "ledgerState", "entryState", "spend", "recordDelivery", "finish", "refuse", "markBlocked",
  "sweep", "cap", "eraState", "windowSet", "closeWindow",
];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));

/**
 * Install the seal module's implementation:
 *   insertSealed(db, entry, opts?) → Promise<{queued: true, lamport, entryUuid, generation}> (throws)
 *   verify(row, opts?)            → `{ ok, reason, hold? }`, synchronous
 *   allocateId(table, opts?)      → the next free id above hw (throws when hw is unset / exhausted)
 *   idInRange(table, id, opts?)   → boolean (false when it cannot judge)
 *   highWater(table, opts?)       → number|null
 *   setHighWater(table, value, opts?) → number (never lowered, capped)
 *   advanceHighWater(table, id, opts?) → number|null (a host INSERT outside the seal: the live path,
 *                                        an inbound apply)
 *   keyId(opts?)                  → this process's K_sync key id (16 hex), or null (never the key)
 *   queueBlocked(db, entry, opts?) → seal an out-of-range id and leave it `blocked: "id-range"` (I3)
 */
export function installSyncOutboxSealImpl(impl = {}) {
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
}

/** Forget the installed implementation (the test seam). */
export function clearSyncOutboxSeal() {
  for (const k of IMPL_KEYS) slot[k] = null;
}

/** True when this process can write and verify a sealed outbox row. */
export function syncOutboxSealInstalled() {
  return typeof slot.insertSealed === "function" && typeof slot.verify === "function";
}

function unavailable() {
  const err = new Error("Crow cannot queue a sync change in this process (no sync outbox seal installed).");
  err.code = SYNC_OUTBOX_SEAL_UNAVAILABLE;
  return err;
}

/**
 * Write one SEALED `sync_outbox` row. `entry`: `{table, op, row, author}` — `author` is `"owner"` or
 * `"bot:<id>"` and is local only (never part of `row_json`). With the door env present (PR2) the
 * caller takes that path instead; here it always throws when nothing is installed.
 * @returns {Promise<{queued: true, lamport: number, entryUuid: string, generation: number}>}
 */
export async function insertSealed(db, entry, opts = {}) {
  if (typeof slot.insertSealed !== "function") throw unavailable();
  return slot.insertSealed(db, entry, opts);
}

/**
 * Verify one row. `hold: true` on a refusal means "cannot judge now" (no seal installed, no usable
 * key, the ledger unreadable): leave the row alone, never mark it refused.
 * @returns {{ok: boolean, reason: string, hold?: boolean}}
 */
export function verifyOutboxRowSealed(row, opts = {}) {
  if (typeof slot.verify !== "function") return { ok: false, reason: "no-seal", hold: true };
  try { return slot.verify(row, opts); } catch { return { ok: false, reason: "unverified", hold: true }; }
}

/** The next free id for a host writer (throws `SYNC_OUTBOX_SEAL_UNAVAILABLE` with no seal). */
export function allocateIdSealed(table, opts = {}) {
  if (typeof slot.allocateId !== "function") throw unavailable();
  return slot.allocateId(table, opts);
}

/** Is this id inside the table's high-water window? Nothing installed → false (fail closed). */
export function idInRangeSealed(table, id, opts = {}) {
  if (typeof slot.idInRange !== "function") return false;
  try { return slot.idInRange(table, id, opts) === true; } catch { return false; }
}

/** The table's high-water mark, or null when unset / no seal. */
export function outboxHighWaterSealed(table, opts = {}) {
  if (typeof slot.highWater !== "function") return null;
  try {
    const v = slot.highWater(table, opts);
    return Number.isSafeInteger(v) ? v : null;
  } catch { return null; }
}

/** Seed or raise a table's high-water mark (the boot converter and the owner CLI). */
export function setOutboxHighWaterSealed(table, value, opts = {}) {
  if (typeof slot.setHighWater !== "function") throw unavailable();
  return slot.setHighWater(table, value, opts);
}

/**
 * The ADVANCE for a host INSERT that wrote outside the seal (the live `emitChange` path, an inbound
 * apply): move the table's high-water mark to the id just written, under the same rules as the seal's
 * own (`insertSealed`). Best effort — null when nothing could be judged.
 */
export function advanceHighWaterSealed(table, id, opts = {}) {
  if (typeof slot.advanceHighWater !== "function") return null;
  try {
    const v = slot.advanceHighWater(table, Number(id), opts);
    return Number.isSafeInteger(v) ? v : null;
  } catch { return null; }
}

/**
 * This process's K_sync KEY ID (16 hex) — never the key. The drain and the review use it to tell a row
 * sealed under the CURRENT key from one sealed under another key id (a forged row, or a stdio child
 * still holding the old key after a reset): the latter is HELD, never claimed and never refused.
 * `null` means no usable key here, so nothing can be judged.
 */
export function outboxKeyIdSealed(opts = {}) {
  if (typeof slot.keyId !== "function") return null;
  try {
    const id = slot.keyId(opts);
    return typeof id === "string" && /^[0-9a-f]{16}$/.test(id) ? id : null;
  } catch { return null; }
}

/**
 * Seal an OUT-OF-RANGE id and leave it blocked (design §2.4's live path, I3): the change is queued so
 * the owner can `--raise-hw` it into range, and never emitted. Throws when no seal is installed.
 * @returns {Promise<{queued: true, blocked: "id-range", lamport: number, entryUuid?: string}>}
 */
export async function queueBlockedIdRangeSealed(db, entry, opts = {}) {
  if (typeof slot.queueBlocked !== "function") throw unavailable();
  return slot.queueBlocked(db, entry, opts);
}

// ─── the drain's lifecycle (§2.4/§2.5), behind the same seam ─────────────────

/**
 * The host ledger, as the drain must see it. `{ok: false}` is a HOLD: the row is left alone and the
 * pass stops (nothing can be judged without the record).
 * @returns {{ok: true, entries: object, hw: object, windowSet: object} | {ok: false, reason: string}}
 */
export function outboxLedgerStateSealed(opts = {}) {
  if (typeof slot.ledgerState !== "function") return { ok: false, reason: "no-seal" };
  try { return slot.ledgerState(opts); } catch { return { ok: false, reason: "ledger-unreadable" }; }
}

/** One entry, or `{ok: false, reason: "missing"}` — a missing entry is a replay. */
export function outboxEntryStateSealed(entryUuid, opts = {}) {
  if (typeof slot.entryState !== "function") return { ok: false, reason: "no-seal" };
  try { return slot.entryState(entryUuid, opts); } catch { return { ok: false, reason: "ledger-unreadable" }; }
}

/** `queued` → `sending`, BEFORE the first emit (the spend). `{ok:false}` is a replay. */
export function spendOutboxEntrySealed(entryUuid, meta = {}, opts = {}) {
  if (typeof slot.spend !== "function") return { ok: false, reason: "no-seal" };
  try { return slot.spend(entryUuid, meta, opts); } catch { return { ok: false, reason: "ledger-unwritable" }; }
}

/** Record the peers a change really reached. */
export function recordOutboxDeliverySealed(entryUuid, peers = [], opts = {}) {
  if (typeof slot.recordDelivery !== "function") return { ok: false, delivered: {} };
  try { return slot.recordDelivery(entryUuid, peers, opts); } catch { return { ok: false, delivered: {} }; }
}

/** DONE: drop the entry (the row was delivered to every target, or was never deliverable). */
export function finishOutboxEntrySealed(entryUuid, opts = {}) {
  if (typeof slot.finish !== "function") return false;
  try { return slot.finish(entryUuid, opts) === true; } catch { return false; }
}

/** Terminal refusal of an entry a WRITER created (false when there is none — N3). */
export function refuseOutboxEntrySealed(entryUuid, reason, opts = {}) {
  if (typeof slot.refuse !== "function") return false;
  try { return slot.refuse(entryUuid, reason, opts) === true; } catch { return false; }
}

/** Mark a queued entry blocked (an out-of-range id), re-checked every pass. */
export function markOutboxBlockedSealed(entryUuid, blocked, opts = {}) {
  if (typeof slot.markBlocked !== "function") return false;
  try { return slot.markBlocked(entryUuid, blocked, opts) === true; } catch { return false; }
}

/** The liveness sweep (I1). Nothing installed → `{hold: "no-seal"}` and no change. */
export function sweepOutboxLedgerSealed(args = {}, opts = {}) {
  if (typeof slot.sweep !== "function") return { pruned: [], stuck: [], refusedPruned: 0, hold: "no-seal" };
  try { return slot.sweep(args, opts); } catch { return { pruned: [], stuck: [], refusedPruned: 0, hold: "ledger-unwritable" }; }
}

/** §2.6: the cap over LIVE entries, evicting only a verified victim. */
export async function enforceOutboxCapSealed(db, cap, opts = {}) {
  if (typeof slot.cap !== "function") return { count: 0, evicted: 0, hold: "no-seal" };
  return slot.cap(db, cap, opts);
}

/** The era record's state (`converted` | `pre-era` | `absent` | `unreadable` | …). */
export function outboxEraStateSealed(opts = {}) {
  if (typeof slot.eraState !== "function") return { state: "absent" };
  try { return slot.eraState(opts); } catch { return { state: "unreadable" }; }
}

// ─── the deploy-window snapshot (§2.5, the two held classes) ─────────────────

/**
 * The ledger's `window_set` (`{<outbox id>: <digest>}`), or `{ok: false, reason}` — a read nothing
 * can judge means NO row is in the deploy-window class, which puts every held row in the safe
 * (post-window) class.
 * @returns {{ok: true, windowSet: object} | {ok: false, reason: string}}
 */
export function readOutboxWindowSetSealed(opts = {}) {
  if (typeof slot.windowSet !== "function") return { ok: false, reason: "no-seal" };
  try { return slot.windowSet(opts); } catch { return { ok: false, reason: "ledger-unreadable" }; }
}

/**
 * Replace the snapshot with exactly `set` (`{<outbox id>: <64-hex digest>}`); refuses past its cap
 * (`reason: "too-many"`) rather than truncating, so a class is never half-recorded.
 * @returns {{ok: true, count: number} | {ok: false, reason: string, count?: number}}
 */
export function closeOutboxWindowSealed(set = {}, opts = {}) {
  if (typeof slot.closeWindow !== "function") return { ok: false, reason: "no-seal" };
  try { return slot.closeWindow(set, opts); } catch (err) { return { ok: false, reason: String(err?.code || "ledger-unwritable") }; }
}

// ─── the derived-key probe, and the one reviewed dynamic import ──────────────

let unavailableLogged = false;
function noteUnavailable() {
  if (unavailableLogged) return;
  unavailableLogged = true;
  console.warn(
    "[sync-outbox] no sync outbox key in this process, so it cannot seal a sync change (nothing was written); "
    + "the derived key is written by the gateway's boot (secrets/sync-outbox.key)",
  );
}

/** This process's Crow home, from the ONE resolver (`servers/shared/crow-home.js`). */
function resolveHome(opts = {}) {
  if (opts.secretsDir) return null;
  if (opts.crowHome) return opts.crowHome;
  if (process.env.CROW_HOME) return process.env.CROW_HOME;
  // Under `node --test` an unset CROW_HOME means the suite's scratch env is missing: answer "no home"
  // rather than probe a real operator home (resolveCrowHome refuses that case with a throw).
  if (process.env.NODE_TEST_CONTEXT) return null;
  return resolveCrowHome();
}

function uidOf() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * The probe: is `secrets/sync-outbox.key` a key file THIS process may seal with?
 *   - `secrets/` is a real directory (not a symlink to one), this uid's, exactly 0700;
 *   - the key is a regular file opened `O_NOFOLLOW`, this uid's, no group/other bits, exactly 32 bytes.
 * Anything else answers false (fail closed) — no install, no line about the key's contents.
 */
function probeDerivedKeyPath(secretsDir) {
  const uid = uidOf();
  let st;
  try { st = lstatSync(secretsDir); } catch { return null; }
  if (!st.isDirectory() || (st.mode & 0o777) !== 0o700) return null;
  if (uid !== null && st.uid !== uid) return null;
  const path = join(secretsDir, KEY_FILENAME);
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size !== KEY_BYTES || (fst.mode & 0o077) !== 0 || (uid !== null && fst.uid !== uid)) return null;
    return path;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* closed */ } }
  }
}

/**
 * Install the seal in THIS process, if — and only if — the derived key is really here.
 *
 * Called by the owner's stdio entries (the memory server, sharing and Ramble), by the gateway's boot
 * and by the operator CLIs. They never hold the master: they hold the derived key file, or nothing.
 *
 * @param {{crowHome?: string, secretsDir?: string}} [opts]
 * @returns {Promise<boolean>} true when a seal is installed (in this process, after this call)
 */
export async function maybeInstallHostOutboxSeal(opts = {}) {
  if (syncOutboxSealInstalled()) return true;
  const home = resolveHome(opts);
  const secretsDir = opts.secretsDir || (home ? join(home, "secrets") : null);
  const keyPath = secretsDir ? probeDerivedKeyPath(secretsDir) : null;
  if (!keyPath) {
    noteUnavailable();
    return false;
  }
  try {
    // ONE reviewed non-literal import: the specifier is fixed by construction (this module's own
    // directory), and it happens only after the probe above. `tests/bot-seed-import-guard.test.js`
    // records this file in ALLOWED_DYNAMIC_IMPORT.
    const url = new URL(`./sync-outbox-seal.js`, import.meta.url);
    const mod = await import(url.href);
    if (typeof mod.installSyncOutboxSeal === "function") mod.installSyncOutboxSeal();
    return syncOutboxSealInstalled();
  } catch {
    return false;
  }
}