/**
 * The queue's SEAL (owner's stopgap decision): only a queued change this process can prove it queued replays — and the
 * proof is a key no bot ever holds.
 *
 * Why. A pending-change row lives in `workspace_pending_changes` in crow.db, and a contained bot has crow.db bound
 * READ-WRITE. Replay used to trust the row's own columns (`tool`, `args_json`, `precondition_json`, `actor_json`),
 * so a bot could insert a row — or rewrite one — and have the close-time applier run it AS THE OWNER or as a person.
 * Checking `actor_json.kind` alone is no help: a bot can write `{"kind":"owner"}`. So the row now carries a MAC
 * (`seal`) computed with a key that no bot ever holds:
 *
 *   <CROW_HOME>/secrets/workspace-queue.key   — 32 random bytes, 64 hex chars, mode 0600, in the 0700 `secrets`
 *                                               directory, which a contained bot's sandbox is never bound.
 *
 * Only the GATEWAY side creates that file (`ensureQueueKey`, called from panel/routes.js before the queue worker
 * starts: O_EXCL, never overwritten). A row is sealed at enqueue by the process that holds the key — and only from a
 * caller that is not a bot and not a peer (queue/store.js `mayQueue`, actor.js; an ACTOR-LESS caller, the gateway's own
 * owner child, is included, and stores `actor_json` null exactly as before) — and verified before ANY apply: see
 * queue/apply.js (close-time), queue/store.js (enqueue) and live/routes-live.js (the live offer/claim). A row with no
 * seal, a rewritten row, a seal copied from another row, an `actor_json` naming a bot or a peer, or a key this process
 * cannot read all fail closed: the row is never applied.
 *
 * The reader follows the repo's owner-file pattern (servers/shared/bot-storage-key.js, servers/gateway/models/
 * local-model-servers.js): the DIRECTORY must be a real (not symlinked) directory this user owns at mode 0700, and
 * the file must be opened with O_NOFOLLOW, then judged on the descriptor that was opened — regular, this user's, no
 * group/other bits, exactly 64 bytes of hex — and read from that same descriptor. It is deliberately
 * self-contained: a bundle `server/` file may not import servers/sharing/identity.js or secret-box.js
 * (tests/bot-seed-import-guard.test.js), and nothing here is shared with the instance seed or the keychain.
 *
 * ROUND 3 (state seal). The enqueue seal proves which columns were queued; it says nothing about what a row BECAME
 * afterwards (`state`, `version_id`, `inverse_json`, `result_json` are written by the applier, the live ack, verify,
 * cancel and undo). A bot could plant a value in those columns and have it laundered through an ordinary path — undo
 * enqueued a NEW, freshly sealed owner row from a planted `inverse_json`/`version_id`. So the key holder now writes a
 * second seal, `state_seal` (below), on EVERY post-enqueue write, and undo verifies it before reading either column.
 * The other half of round 3 — a replay of an earlier, validly sealed state (a terminal row copied back to `pending`) —
 * is covered outside crow.db, by the terminal record in queue/terminal.js, which `ensureQueueKey` creates beside the key.
 *
 * The key is NEVER logged, returned to a tool, or put in a row.
 *
 * ROUND 4 (verify, then re-seal). Rounds 1–3 sealed rows but the key holder still RE-SEALED rows it had never
 * verified: `setPath` re-sealed whatever a bot had inserted for a real file_id, `markVerified` re-sealed a row whose
 * `state_seal` a bot had NULLed (the absent seal was read as "untouched"), and `cas`/`sealColumns`/`claimUndo`/
 * `releaseUndo`/`recoverStranded` sealed columns they had not proved. So bot-written data became a valid seal through
 * Crow's own key. The rule is now one helper, `verifyRow` (below): NOTHING is re-sealed unless it verifies first. The
 * enqueue seal also covers `created_at`/`requested_by`/`open_by_json`, and the state seal covers `claim_count`,
 * `verified`, the lease columns and `open_by_json`, all under new label versions ("enqueue-v2", "state-v2").
 *
 * ROUND 6 (the generation the bot cannot rewind). Round 4's `verifyRow` still accepted a row with NO state seal when
 * it was "exactly as enqueued" — and a bot could take a row that LEFT `pending` without ending (`claimed_live`, the
 * editor may already have applied it; `applying_close`; `unknown_after_claim`), reset every post-enqueue column to its
 * INSERT value and NULL `state_seal`, and the change was offered and applied a SECOND time. Writing a state seal at
 * enqueue is not enough on its own (the bot can copy that first, validly sealed state back), so the key holder now
 * keeps a per-row TRANSITION COUNTER outside crow.db (queue/generations.js), takes its next generation AS PART OF every
 * verify-then-reseal write (`withGenerationBump`: the row UPDATE and the counter commit together, and a lost CAS spends
 * nothing), and seals the generation INSIDE the state seal (label "state-v3", stored as `<generation>:<hmac>`). A state
 * seal is written AT ENQUEUE too (generation 0), `verifyRow` ALWAYS requires one, and the sealed generation must equal
 * the record's current generation for that id (a missing entry is 0). A seal that is behind the record — a crash
 * between the UPDATE and the record write, or a bot's rolled-back copy of an earlier valid state — is refused; there is
 * no "stored + 1 is also fine" recovery, because that would reopen the rewind. The AGE rule runs before the generation is
 * consulted, so a pruned entry (which reads as 0) can never re-accept an old row.
 */
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { ensureTerminalRecord } from "./terminal.js";
import { ensureGenerationRecord, generationOf } from "./generations.js";

/** The key file's name inside `<CROW_HOME>/secrets`. */
export const QUEUE_KEY_FILE = "workspace-queue.key";
/** 32 random bytes, stored as lowercase hex. */
export const QUEUE_KEY_BYTES = 32;
export const QUEUE_KEY_HEX_LEN = QUEUE_KEY_BYTES * 2;
/**
 * The queue's row retention: a row whose SEALED `created_at` is older than this is refused in every gate. It is the
 * same 7 days `store.js` uses as `EXPIRY_MS` (which re-exports this), so a pruned terminal id can never come back:
 * the row would be over retention, and its age is inside the enqueue seal.
 */
export const QUEUE_RETENTION_MS = 7 * 86400e3;
/**
 * The label of the ENQUEUE seal's canonical input. Versioned, so a change to what the seal covers is a new family and
 * an old seal can never verify under the new rules (no migration: rows the key holder did not seal are refused anyway).
 */
export const QUEUE_SEAL_LABEL = "enqueue-v2";
/**
 * The columns the enqueue seal covers, in order. `id` and `seq` are in it, so a seal is valid for exactly ONE row: a
 * seal copied onto another row, or a row whose id/seq/path/tool/args/precondition/actor was rewritten, never verifies.
 * ROUND 4 adds the row's AGE and the two other columns the INSERT writes (`created_at`, `requested_by`, and
 * `open_by_json`, which the INSERT stores from the lock), so none of them can be rewritten under a valid seal.
 */
export const QUEUE_SEAL_FIELDS = Object.freeze(["id", "file_id", "path", "doc_key", "seq", "tool", "args_json", "precondition_json", "actor_json", "created_at", "requested_by", "open_by_json"]);

/** This process cannot seal or verify a queued change (a bot or peer caller, or a key it must not read). */
export class UnsealableQueueError extends Error {
  constructor(reason) {
    super(`the queue cannot be sealed (${reason})`);
    this.name = "UnsealableQueueError";
    /** NOT a tool error code: callers turn this into the refusal their own path already uses. */
    this.code = "queue_unsealable";
    this.reason = reason;
  }
}
export const isUnsealable = (e) => e instanceof UnsealableQueueError;

/** The Crow home this process uses (the same rule as config.js). */
export const crowHome = () => process.env.CROW_HOME || join(homedir(), ".crow");
/** `<CROW_HOME>/secrets/workspace-queue.key`. */
export const queueKeyPath = (home = crowHome()) => join(String(home), "secrets", QUEUE_KEY_FILE);

const ownerOnly = (st) => (typeof process.getuid === "function" ? Number(st.uid) === process.getuid() : true) && (Number(st.mode) & 0o077) === 0;

/**
 * The 0700 `secrets` directory, or the reason it will not be trusted. Never created or repaired here: a directory
 * another principal can read (or that was swapped for a symlink) makes the file inside it untrustworthy however the
 * file itself looks.
 */
function trustedSecretsDir(home) {
  const dir = dirname(queueKeyPath(home));
  let st;
  try { st = lstatSync(dir); } catch (e) { return { ok: false, reason: e?.code === "ENOENT" ? "missing" : `its secrets directory cannot be examined (${e?.code || "read error"})` }; }
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) return { ok: false, reason: "its secrets directory is a symbolic link" };
  if (typeof st.isDirectory !== "function" || !st.isDirectory()) return { ok: false, reason: "its secrets directory is not a directory" };
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) return { ok: false, reason: "its secrets directory is not owned by this user" };
  const mode = Number(st.mode) & 0o777;
  if (mode !== 0o700) return { ok: false, reason: `its secrets directory is not owner-only (mode ${mode.toString(8)})` };
  return { ok: true, reason: null };
}

/**
 * Create `<CROW_HOME>/secrets/workspace-queue.key` if it is not there yet — GATEWAY SIDE only (panel/routes.js calls
 * it before the queue worker starts). O_EXCL: an existing file is never touched (not rewritten, not re-keyed), so
 * rows sealed earlier keep verifying. The key is never returned or logged.
 *
 * The queue's TERMINAL record (queue/terminal.js) is created here too, on every call (absent only): the record is the
 * one fact a bot cannot replay, so a MISSING one has to mean a fault the queue fails closed on, never "nothing was
 * terminal yet". Its own try: a record that cannot be created only logs (the key itself is unaffected), and the queue
 * then refuses claims and applies instead of trusting absent state.
 * @returns {{created: boolean}}
 */
export function ensureQueueKey(home = crowHome()) {
  const path = queueKeyPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let created = true;
  let fd;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e; // an existing key is never overwritten
    created = false;
  }
  if (created) {
    try {
      fchmodSync(fd, 0o600); // whatever the umask said
      writeSync(fd, randomBytes(QUEUE_KEY_BYTES).toString("hex"));
    } finally { closeSync(fd); }
  }
  try { ensureTerminalRecord(home); }
  catch (e) { console.warn(`[workspace-queue] could not create its terminal record: ${/^[A-Z]+$/.test(String(e?.code)) ? e.code : "error"}`); }
  // ROUND 6: the transition counter's record, beside the terminal one. A MISSING record has to mean a fault the queue
  // fails closed on (see queue/generations.js), so the gateway creates it here, at boot.
  try { ensureGenerationRecord(home); }
  catch (e) { console.warn(`[workspace-queue] could not create its generation record: ${/^[A-Z]+$/.test(String(e?.code)) ? e.code : "error"}`); }
  return { created };
}

/**
 * This instance's queue key, as a Buffer, read through ONE opened descriptor (so the file judged is the file read).
 * Throws UnsealableQueueError with a short, value-free reason when there is no usable key — the caller must then
 * refuse to queue and refuse to apply, never fall back to anything.
 */
export function queueKey(home = crowHome()) {
  const dir = trustedSecretsDir(home);
  if (!dir.ok) throw new UnsealableQueueError(dir.reason);
  let fd;
  try { fd = openSync(queueKeyPath(home), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (e) { throw new UnsealableQueueError(e?.code === "ENOENT" ? "missing" : e?.code === "ELOOP" ? "it is a symbolic link" : `it cannot be opened (${e?.code || "read error"})`); }
  try {
    const st = fstatSync(fd);
    if (typeof st.isFile !== "function" || !st.isFile()) throw new UnsealableQueueError("it is not a regular file");
    if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new UnsealableQueueError("it is not owned by this user");
    if (!ownerOnly(st)) throw new UnsealableQueueError(`it is readable by other users (mode ${(Number(st.mode) & 0o777).toString(8)})`);
    if (Number(st.size) !== QUEUE_KEY_HEX_LEN) throw new UnsealableQueueError(`it is not ${QUEUE_KEY_HEX_LEN} bytes (${Number(st.size)})`);
    const buf = Buffer.alloc(QUEUE_KEY_HEX_LEN);
    let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, off); if (n <= 0) break; off += n; }
    if (off !== QUEUE_KEY_HEX_LEN) throw new UnsealableQueueError("it could not be read in full");
    const hex = buf.toString("latin1");
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new UnsealableQueueError("it is not 32 bytes of lowercase hex");
    return Buffer.from(hex, "hex");
  } finally { try { closeSync(fd); } catch { /* already closed */ } }
}

/** The ONE canonical form of the sealed columns: a JSON array of the label and exactly QUEUE_SEAL_FIELDS, in order. */
export function canonicalSealInput(row) {
  const str = (v) => (v === undefined || v === null ? null : String(v));
  return JSON.stringify([
    QUEUE_SEAL_LABEL,
    String(row.id), Number(row.file_id), String(row.path), str(row.doc_key), Number(row.seq),
    String(row.tool), String(row.args_json), str(row.precondition_json), str(row.actor_json),
    Number(row.created_at), str(row.requested_by), str(row.open_by_json),
  ]);
}

/** HMAC-SHA256 over the canonical columns, hex. Throws (no key) rather than return an unkeyed value. */
export function sealFor(row, home = crowHome()) {
  return createHmac("sha256", queueKey(home)).update(canonicalSealInput(row), "utf8").digest("hex");
}

/**
 * The state seal's label: versioned, so a later change to what it covers is a new family and never a silent reuse.
 * ROUND 6: "state-v3" — the row's current GENERATION (queue/generations.js) is now inside the sealed input, so a seal
 * replayed from an earlier valid state can never verify as the row's current one.
 */
export const QUEUE_STATE_SEAL_LABEL = "state-v3";
/**
 * The post-enqueue columns the STATE seal covers, in order (besides `seal`, the row's enqueue seal). ROUND 4 adds the
 * live-claim bookkeeping (`claim_count`, `verified`, `lease_until`, `lease_owner`) and `open_by_json`: a bot that resets
 * `claim_count` on a rolled-back row, or rewrites a lease or the `verified` flag, breaks the seal and is refused.
 */
export const QUEUE_STATE_SEAL_FIELDS = Object.freeze(["state", "version_id", "inverse_json", "result_json", "claim_count", "verified", "lease_until", "lease_owner", "open_by_json"]);
const sealingValue = (v) => (v === undefined || v === null ? null : String(v));

/**
 * The ONE canonical form of the STATE-sealed columns: a JSON array of [label, generation, id, <the row's enqueue
 * seal>, …the QUEUE_STATE_SEAL_FIELDS in order]. `next` overrides the row's stored value per column (a compare-and-set
 * writes the values it is about to store, and `setPath` passes the NEW enqueue seal); everything else is read from the
 * row as it is. The enqueue seal is inside it, so a state seal is valid for exactly one row AND one history of that
 * row; the GENERATION is inside it too, so a copied earlier state never verifies as the row's current one.
 */
export function canonicalStateSealInput(row, next = {}, generation = 0) {
  const pick = (k) => (next && Object.hasOwn(next, k) ? sealingValue(next[k]) : sealingValue(row?.[k]));
  return JSON.stringify([QUEUE_STATE_SEAL_LABEL, Number(generation) || 0, String(row?.id), pick("seal"), ...QUEUE_STATE_SEAL_FIELDS.map(pick)]);
}

/**
 * A state seal, as stored: `<generation>:<64 hex>`. The generation rides in the clear inside the sealed value so the ONE
 * verification can use it — reading it is worthless without the HMAC over it, and the HMAC is worth nothing unless the
 * generation matches the gateway-held record (queue/generations.js).
 * Throws (no key) rather than return an unkeyed value.
 */
export function stateSealFor(row, next = {}, { home = crowHome(), generation = 0 } = {}) {
  const gen = Number(generation) || 0;
  const mac = createHmac("sha256", queueKey(home)).update(canonicalStateSealInput(row, next, gen), "utf8").digest("hex");
  return `${gen}:${mac}`;
}

/** The generation a stored state seal says it was written with (`null` when it is absent or not a seal at all). */
export function sealedGeneration(row) {
  const stored = row?.state_seal;
  if (typeof stored !== "string") return null;
  const m = /^(\d{1,15}):[0-9a-f]{64}$/.exec(stored);
  return m ? Number(m[1]) : null;
}

/**
 * Does this STORED row's `state_seal` cover exactly the state/claim/undo/result columns it carries, at the generation
 * it says it was written with?
 * - no `state_seal` at all → true unless `requirePresent`. ROUND 6: every gate uses the strict form; the lenient
 *   default is only for callers that ask a narrower question ("was this row ever sealed after enqueue?").
 * - any other value that is not a `<generation>:<64 hex>` seal, or a seal that does not cover these columns (or whose
 *   generation is not the one the caller requires) → false (never a throw).
 * `generation`, when given, is the generation the seal MUST carry (a caller that already knows the row's generation
 * checks it here instead of recomputing the seal twice). Without it the seal is judged at the generation it states —
 * `verifyRow` is what compares that against the gateway-held record (queue/generations.js).
 * The UNDO path needs the strict form (`stateSealedNow`): its inputs are `version_id` and `inverse_json`, which only
 * exist because the key holder wrote them.
 */
export function stateSealOk(row, home = crowHome(), { requirePresent = false, generation } = {}) {
  try {
    if (!row || typeof row !== "object") return false;
    const stored = row.state_seal;
    if (stored === undefined || stored === null || stored === "") return !requirePresent;
    const sealed = sealedGeneration(row);
    if (sealed === null) return false;
    if (generation !== undefined && sealed !== Number(generation)) return false;
    const want = Buffer.from(stateSealFor(row, {}, { home, generation: sealed }).split(":")[1], "hex");
    const got = Buffer.from(String(stored).split(":")[1], "hex");
    return want.length === got.length && want.length > 0 && timingSafeEqual(want, got);
  } catch { return false; }
}

/** The strict form (undo): the row's state must be SEALED, not merely untouched since enqueue. */
export const stateSealedNow = (row, home = crowHome()) => stateSealOk(row, home, { requirePresent: true });

/**
 * Replay-side actor rule (defense in depth, and the ONLY actor rule left at replay): a row whose `actor_json` names a
 * bot or a peer is refused even when its seal verifies, and so is any kind the tools never write. `null` is the
 * gateway's own actor-less owner child (stored as JSON null, authoring as "Crow"), and `{"kind":"owner"}` is the
 * explicit owner actor — both were written by `mayQueue` (actor.js), so this only ever bites a row some future writer
 * sealed with a bot's or peer's name, never anything the tools queue today. The seal itself is the gate.
 */
const replayActorOk = (actor) => actor === null || (!!actor && typeof actor === "object" && !Array.isArray(actor) && actor.kind === "owner");

/**
 * Is this STORED row (as read from crow.db) exactly what its seal covers, queued by a caller that was allowed to queue?
 * false — never a throw — for a missing/short/mismatched seal, an unreadable key, or an `actor_json` naming a bot or a
 * peer (defense in depth: a row the tools never write can never be applied).
 */
export function sealOk(row, home = crowHome()) {
  try {
    if (!row || typeof row !== "object") return false;
    const actor = typeof row.actor_json === "string" ? JSON.parse(row.actor_json) : null;
    if (!replayActorOk(actor)) return false;
    if (typeof row.seal !== "string" || !/^[0-9a-f]{64}$/.test(row.seal)) return false;
    const want = Buffer.from(sealFor(row, home), "hex");
    const got = Buffer.from(row.seal, "hex");
    return want.length === got.length && want.length > 0 && timingSafeEqual(want, got);
  } catch { return false; }
}

/**
 * ROUND 4 (the root bug: key-holder writes re-sealed rows they never verified, laundering bot-written data into valid
 * seals). This is the ONE way to judge a stored row — every gate (claim, offer, apply, verify, undo) and every
 * key-holder write calls it, and nothing else may decide that a row is trustworthy:
 *
 *  1. the ENQUEUE seal verifies over the row's stored columns (`sealOk`, which also refuses a bot/peer actor_json);
 *  2. AND the STATE seal verifies over the row's current post-enqueue columns AND the row's current enqueue seal. ROUND
 *     6 drops the old "no state seal and exactly as enqueued" branch (`exactlyAsEnqueued`): a row is sealed AT ENQUEUE
 *     now, and a row with no state seal at all is `unsealed` — that branch is exactly what let a row that had LEFT
 *     `pending` be rewound to the enqueue shape and applied again;
 *  3. and the row's SEALED `created_at` is not older than the queue's retention (`QUEUE_RETENTION_MS`), so a terminal
 *     row whose id was pruned from the terminal record can never come back by rewriting its age. ROUND 6: this age rule
 *     runs BEFORE the generation below, so a PRUNED generation entry (which reads as 0) can never re-accept an old row;
 *  4. AND the generation inside the state seal equals the gateway-held record's current generation for this row
 *     (queue/generations.js; a missing entry is 0, an unreadable record refuses everything). A seal that is BEHIND the
 *     record is refused, with no "stored + 1" recovery: that is what a crashed transition and a bot's rolled-back copy
 *     of an earlier valid state both look like.
 *
 * ROUND 5 — the age rule is SPLIT from the seal rule. `aged: true` means steps 1 and 2 PASSED: the seals verify and the
 * row is exactly what Crow queued, it has simply waited longer than retention. That is the owner's own change, so every
 * gate routes it to the queue's ordinary EXPIRED end state (`expired`, recorded terminal, the 7-day notice) — never to
 * the `failed: unsealed` refusal, whose wording is a claim about a row Crow cannot confirm. `aged: false` with `ok:
 * false` is the only "Crow cannot confirm this" case: a seal that does not verify, or a row rewritten after enqueue.
 *
 * Returns `{ok, reason, aged}` — never throws (an unreadable key is `{ok:false}`). Callers must read `aged` before
 * turning `!ok` into a refusal.
 */
export function verifyRow(row, home = crowHome(), { now = Date.now() } = {}) {
  if (!row || typeof row !== "object") return { ok: false, reason: "unsealed", aged: false };
  if (!sealOk(row, home)) return { ok: false, reason: "unsealed", aged: false };
  // ROUND 6: a state seal is ALWAYS required now (the enqueue writes one at generation 0), and it must verify over the
  // columns the row carries — whatever generation it states; the record is consulted only after the age rule.
  if (!stateSealOk(row, home, { requirePresent: true })) return { ok: false, reason: "unsealed", aged: false };
  const created = Number(row.created_at);
  // aged: the seals above VERIFIED — this is Crow's own row, past retention (see the ROUND 5 note above). ROUND 6: this
  // runs BEFORE the generation, so a pruned entry can never re-accept an old row.
  if (!Number.isFinite(created) || created < now - QUEUE_RETENTION_MS) return { ok: false, reason: "unsealed", aged: true };
  // ROUND 6: the sealed generation must be the generation the gateway-held record holds for this row right now. A record
  // that cannot be read safely refuses the row (fail closed); a seal that is behind it refuses the row too.
  const sealed = sealedGeneration(row);
  const current = generationOf(String(row.id), home);
  if (current === null || sealed === null || sealed !== current) return { ok: false, reason: "unsealed", aged: false };
  return { ok: true, reason: null, aged: false };
}