/**
 * Pending-change rows (spec §5.6). Every state transition is a compare-and-set in the single crow.db
 * (`UPDATE … WHERE id=? AND state=?`), so the live plugin and the close-time applier can both claim and only one wins.
 */
import { randomBytes } from "node:crypto";
import { WsError } from "../result.js";
import { mayQueue } from "../actor.js";
import { sealFor, stateSealFor, verifyRow, UnsealableQueueError, QUEUE_RETENTION_MS, sealedGeneration } from "./seal.js";
import { clearTerminal, noteTerminal } from "./terminal.js";
import { withGenerationBump, generationOf } from "./generations.js";

export const STATES = Object.freeze(["pending", "claimed_live", "applying_close", "applied_live", "applied_close", "failed", "cancelled", "expired", "unknown_after_claim"]);
/** The ONE terminal-state list (spec §5.6); everything else that orders or offers changes imports it. */
export const TERMINAL = Object.freeze(new Set(["applied_live", "applied_close", "failed", "cancelled", "expired"]));
/** A row's whole life: seal.js owns the number (its gates refuse a row whose SEALED created_at is older). */
export const EXPIRY_MS = QUEUE_RETENTION_MS;
const now = () => Date.now();
/** A change_id: pc_<base36 time><12 hex>. */
export const CHANGE_ID_RE = /^pc_[0-9a-z]{6,40}$/;
/**
 * This process's identity as a close-time applier (per boot). A close-time claim (→ applying_close) records it with
 * a lease; every later transition of that row is owner-checked, and recoverStranded only takes rows whose lease ran
 * out — so a second applier (an orphan or overlapping gateway on the same crow.db) never re-applies an in-flight row.
 */
export const APPLIER_ID = `close:${process.pid}:${randomBytes(6).toString("hex")}`;
// Final review L1: 30 min — a close-time apply whose PUT is slow must not lose its lease (another applier would then
// decide by postcondition while the late PUT may still land). A lease heartbeat is the follow-up.
export const APPLY_LEASE_MS = 30 * 60e3;
const newId = () => `pc_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
const PATCHABLE = new Set(["lease_until", "lease_owner", "claim_count", "result_json", "version_id", "inverse_json", "verified", "doc_key"]);

export async function get(db, id) { return (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE id=?", args: [String(id)] })).rows[0] || null; }

/**
 * Record a pending change. STOPGAP: a row may be queued by any caller that is not a bot or a peer (`mayQueue`,
 * actor.js — `null`, the gateway's own actor-less owner child, included), and only when this process can read the queue
 * key — the row then carries a `seal` over every column the applier trusts (queue/seal.js). The KEY is the gate: a
 * contained bot's sandbox is never bound `<CROW_HOME>/secrets`, so it cannot seal a row at all. A bot or peer actor,
 * an unknown kind, or an unreadable key throws UnsealableQueueError: nothing is written, and the caller answers with
 * the refusal its own path already uses. The seal is why a forged row in bot-writable crow.db can never replay.
 * ROUND 6: the INSERT also writes a STATE seal (`state_seal`) over the state it stores, at generation 0 — a row is
 * sealed from the first moment, so `verifyRow` never has to fall back to "no state seal and exactly as enqueued" (the
 * branch a rewound row used). The row needs no generation entry yet: a missing entry reads as generation 0.
 */
export async function enqueue(db, r) {
  if (!mayQueue(r.actor)) throw new UnsealableQueueError("the caller may not queue a change");
  const id = newId(); const t = now();
  const args_json = JSON.stringify(r.args ?? {});
  const precondition_json = JSON.stringify(r.precondition ?? null);
  const actor_json = JSON.stringify(r.actor); // null stays null (the gateway's actor-less owner child); the seal covers it
  const open_by_json = JSON.stringify(r.openBy ?? []);
  const requested_by = r.requestedBy ?? null;
  // seq = max+1 per file, read BEFORE the INSERT so the seal can cover it; UNIQUE(file_id, seq) turns a race into a retry
  for (let i = 0; ; i++) {
    try {
      const seq = Number((await db.execute({ sql: "SELECT COALESCE(MAX(seq),0)+1 AS seq FROM workspace_pending_changes WHERE file_id=?", args: [r.fileId] })).rows[0].seq);
      // the seal covers every column this INSERT writes (ROUND 4: created_at, requested_by and open_by_json too)
      const row = { id, file_id: Number(r.fileId), path: r.path, doc_key: r.key ?? null, seq, tool: r.tool, args_json, precondition_json, actor_json, created_at: t, requested_by, open_by_json };
      const seal = sealFor(row); // throws (no key) → nothing is queued unsealed
      // ROUND 6: the state seal AT ENQUEUE, generation 0 — over the state and column defaults this INSERT stores
      const state_seal = stateSealFor({ ...row, seal }, { state: "pending", claim_count: 0, verified: 0 }, { generation: 0 });
      await db.execute({ sql: `INSERT INTO workspace_pending_changes (id,file_id,path,seq,doc_key,tool,args_json,precondition_json,state,open_by_json,requested_by,actor_json,seal,state_seal,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?,?)`,
        args: [row.id, row.file_id, row.path, row.seq, row.doc_key, row.tool, args_json, precondition_json, open_by_json, requested_by, actor_json, seal, state_seal, t, t] });
      return get(db, id);
    } catch (e) { if (i >= 2 || !/UNIQUE/.test(String(e.message))) throw e; }
  }
}

/**
 * The STATE seal this process would write for `row` with `patch` applied (and, for a compare-and-set, the `state` it is
 * moving to) at `generation` — the values the UPDATE is about to store. `null` when this process cannot seal (no
 * readable key): the write still happens (a queue with no key already refuses every row through `sealOk`), it just
 * carries no state seal.
 * ROUND 3: only the key holder can compute this, so a bot can never re-seal a column it rewrote.
 * ROUND 6: the generation is the one the gateway-held record hands out, so the seal can never be replayed from an
 * earlier state of the row.
 */
function stateSealForPatch(row, patch, state, generation) {
  try { return stateSealFor(row, { ...(state === undefined ? {} : { state }), ...patch }, { generation }); } catch { return null; }
}

/**
 * ROUND 7: a key-holder transition is ONE committed step (queue/generations.js `withGenerationBump`) — the row's next
 * generation is taken, the caller's ONE UPDATE runs against the seals it verified, and only an UPDATE that changed
 * exactly one row writes that generation to the record. `fn` receives the generation the UPDATE must seal and returns
 * true when the UPDATE landed; it must not await anything but that one `db.execute`.
 * `false` means nothing was written: either the counter could not be taken (a lock another writer holds, a corrupt
 * record — then the UPDATE never ran and the row must be left alone, never re-sealed), the UPDATE lost its CAS (the
 * generation stays where it was, so the winner's row still verifies — this is the race round 7 closes), or the record
 * had already moved AHEAD of the row this caller verified (round 8 F1: `verifyRow` ran outside the lock, so another
 * writer may have legitimately moved this row on since — its UPDATE would otherwise land on a bot's copy of exactly the
 * old state and silently undo that transition). `row` is therefore the row the caller READ AND VERIFIED: its SEALED
 * generation is handed to `withGenerationBump` as the one the record must still hold, and the comparison happens under
 * the lock. `expectedGeneration` overrides that for the one refusal site, whose row cannot verify at all.
 */
const generationWarned = new Set();
async function keyHolderWrite(row, fn, expectedGeneration = sealedGeneration(row)) {
  const out = await withGenerationBump(String(row.id), fn, { expectedGeneration });
  if (out.ok) return out.committed === true;
  // the record's own reader already logs the fault once; this names what could not be kept in step, once
  const line = out.committed
    ? `a row UPDATE landed but its generation could not be recorded (${out.reason}); that row is refused as unsealed`
    : `a key-holder transition was refused (${out.reason})`;
  if (!generationWarned.has(line)) { generationWarned.add(line); console.warn(`[workspace-queue] generation record: ${line}`); }
  return false;
}

/** The tail every key-holder UPDATE carries: the exact seals that were verified have to still be on the row. */
const PIN_SEALS = " AND seal IS ? AND state_seal IS ?";
const pinSeals = (row) => [row.seal ?? null, row.state_seal ?? null];

/** Ids already reported by `refuseRow`: one line per row, however many writes meet it in this process. */
const refusedLogged = new Set();
/**
 * ROUND 5: an over-age row whose seals VERIFY takes the queue's ordinary EXPIRED end state — the change simply waited
 * longer than retention. This is NOT an `unsealed` refusal: Crow can confirm exactly what the row is, it is just too
 * old, so the owner must read the 7-day expiry (the worker sends that notice) and never "could not confirm" wording.
 * The id is recorded terminal BEFORE the row moves (so a bot that writes `pending` back over it is still refused), the
 * write carries a fresh state seal over what it stores, and the WHERE pins the state and the seals that were judged.
 * Returns true when the row is now `expired` (already `expired` counts).
 * ROUND 6/7: the transition is one committed step (queue/generations.js `withGenerationBump`): the row's generation is
 * taken, the terminal id is recorded, the UPDATE seals the generation it took, and the generation is written to the
 * record only if that UPDATE landed. A counter that cannot be taken writes NOTHING — no terminal id either, so a queue
 * Crow cannot keep in step never turns a live row into a dead one.
 * ROUND 9: the expectation handed to that step is the record's CURRENT generation, never the row's sealed one (see the
 * line at the call below) — otherwise an AGED row whose seal is behind the record is never ended at all.
 */
export async function expireRow(db, row) {
  const id = String(row.id);
  if (String(row.state) === "expired") return true;
  // expireRow and refuseRow pin the RECORD's current generation, not the row's sealed one: neither caller's row can have
  // its generation trusted (an aged row's age rule answers before the generation, so its seal may sit behind the record,
  // and a refused row does not verify at all), so the lock only guards against the record moving during THIS write.
  return keyHolderWrite(row, async (generation) => {
    if (!noteTerminal(id).ok) return false; // no record, no expiry: fail closed
    const state_seal = stateSealForPatch(row, {}, "expired", generation);
    const res = await db.execute({
      sql: `UPDATE workspace_pending_changes SET state='expired', updated_at=?, state_seal=? WHERE id=? AND state IS ?${PIN_SEALS}`,
      args: [now(), state_seal, String(row.id), row.state ?? null, ...pinSeals(row)],
    });
    return res.rowsAffected === 1;
  }, generationOf(id));
}

/**
 * ROUND 4: a key-holder write met a row it cannot verify (`verifyRow`, seal.js). The row is NEVER re-sealed: it moves
 * to `failed` with the reason `unsealed` — a write that IS sealed, over the state it stores, so it cannot be replayed
 * either — and its id is recorded terminal (the queue's one fact a bot cannot fake). No other column is written.
 * The UPDATE pins the state, the enqueue seal and the state seal that were judged, so a concurrent rewrite makes it a
 * no-op. Returns true when the row is now `failed`.
 * ROUND 5: `aged` is not a seal failure. `verifyRow` sets it for a row whose seals VERIFY and whose sealed `created_at`
 * is past retention, so that row is the owner's own change that waited too long: it takes `expireRow` (the expired end
 * state and notice) and never the `unsealed` wording, which is only for a row Crow cannot confirm.
 * ROUND 6/7: the refusal is itself a key-holder write, so it is ONE committed step (`withGenerationBump`) — the
 * generation is taken, the terminal id recorded, and only a landed UPDATE writes the generation. A counter it cannot
 * take writes nothing at all (no terminal id either: a record Crow cannot read must not turn every pending change into
 * a dead one).
 */
async function refuseRow(db, row, verdict = verifyRow(row)) {
  if (verdict.aged) return expireRow(db, row);
  const id = String(row.id);
  if (!refusedLogged.has(id)) { refusedLogged.add(id); console.warn(`[workspace-queue] refused an unsealed queued change ${id}`); }
  const patch = { result_json: JSON.stringify({ ...resultOf(row), reason: "unsealed" }), lease_owner: null, lease_until: null };
  // F1: a row that does NOT verify has no generation worth trusting (a bot can put any number into a seal it cannot
  // sign), so this write pins the record as THIS process reads it: it lands only while the record has not moved since,
  // and a row whose state sits behind the record is still ended here — visibly — instead of staying in the queue forever.
  const wrote = await keyHolderWrite(row, async (generation) => {
    if (!noteTerminal(id).ok) return false;
    const res = await db.execute({
      sql: `UPDATE workspace_pending_changes SET state='failed', result_json=?, lease_owner=NULL, lease_until=NULL, updated_at=?, state_seal=?
        WHERE id=? AND state IS ? AND seal IS ? AND state_seal IS ?`,
      args: [patch.result_json, now(), stateSealForPatch(row, patch, "failed", generation), id, row.state ?? null, row.seal ?? null, row.state_seal ?? null],
    });
    return res.rowsAffected === 1;
  }, generationOf(String(row.id)));
  return wrote || String(row.state) === "failed";
}

/**
 * Compare-and-set: moves `id` from `from` to `to` (plus patch columns) only if it is still in `from` — and, with
 * `owner`, only if its lease_owner is still `owner` (the applier that claimed it).
 *
 * ROUND 4 "verify, then re-seal": the row it read is judged with `verifyRow` BEFORE any new seal is computed. A row
 * that does not verify is never re-sealed — it is refused (`refuseRow`) and this returns false. The write also
 * carries a fresh `state_seal` over the state and the sealed columns it stores, and its WHERE pins the state, the
 * enqueue seal and the state seal that were verified, so a rewrite made between the read and the write makes it a
 * no-op instead of laundering the rewrite. A move to a TERMINAL state is recorded in the gateway-held terminal record
 * BEFORE the row moves (queue/terminal.js), so a bot that copies the row back to `pending` still finds the id there.
 * A reopen by the key holder (cancel → pending, the Quick edit twin) drops that id again.
 * ROUND 6: the row's gateway-held GENERATION is taken before the row UPDATE and sealed into it — so a bot that copies
 * an earlier, validly sealed state back never matches the record again. ROUND 7: taking it and the UPDATE are ONE
 * committed step (`withGenerationBump`): a counter that cannot be taken refuses the transition (nothing written), and
 * an UPDATE that loses its CAS writes no generation, so the transition that DID land keeps verifying. The bump sits
 * AFTER the terminal record's own bookkeeping and after the `from`/`owner` guard, so a transition that cannot happen
 * never spends a generation.
 */
export async function cas(db, id, from, to, patch = {}, { owner } = {}) {
  if (!STATES.includes(to)) throw new Error(`unknown state ${to}`);
  const cols = Object.keys(patch);
  for (const c of cols) if (!PATCHABLE.has(c)) throw new Error(`not a patchable column: ${c}`);
  const row = await get(db, id);
  if (!row) return false;
  // The transition's own guard, checked BEFORE anything is written: a caller that lost the race (the row is no longer
  // in `from`, or another applier owns it) must cost nothing. ROUND 7: the ONE step below (`keyHolderWrite`) commits the
  // generation only when its UPDATE changed a row, so a lost race between this read and that write leaves the record
  // exactly where the winner put it — the winner's row verifies, and nothing is refused for having lost.
  if (String(row.state) !== String(from)) return false;
  if (owner !== undefined && (row.lease_owner === null || row.lease_owner === undefined || String(row.lease_owner) !== String(owner))) return false;
  const verdict = verifyRow(row);
  if (!verdict.ok) {
    // ROUND 5: a row whose seals verify and whose sealed age is past retention is the queue's own "waited too long"
    // case — `expireOld` asks for exactly this move — so it is expired, never refused as unconfirmed.
    if (verdict.aged && to === "expired") return expireRow(db, row);
    await refuseRow(db, row, verdict);
    return false;
  }
  // STATE ROLLBACK: recorded before the row moves; an unreadable record refuses the move (fail closed). The GENERATION
  // is taken inside the ONE committed step below — after this note, before the UPDATE: a terminal id written for a row
  // whose generation could then not be taken is the same dead row today's order already produces, while taking the
  // generation first would spend one on every refused prerequisite and leave a perfectly good row unverifiable
  // (queue/generations.js).
  if (TERMINAL.has(to)) { if (!noteTerminal(row.id).ok) return false; }
  else if (TERMINAL.has(from)) { if (!clearTerminal(row.id).ok) return false; }
  return keyHolderWrite(row, async (generation) => {
    const state_seal = stateSealForPatch(row, patch, to, generation);
    const sets = ["state=?", "updated_at=?", "state_seal=?", ...cols.map((c) => `${c}=?`)];
    const own = owner === undefined ? "" : " AND lease_owner IS ?";
    const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET ${sets.join(",")} WHERE id=? AND state=?${own}${PIN_SEALS}`, args: [to, now(), state_seal, ...cols.map((c) => patch[c] ?? null), String(id), from, ...(owner === undefined ? [] : [owner]), ...pinSeals(row)] });
    return res.rowsAffected === 1;
  });
}

/**
 * Write SEALED columns (`result_json`, `version_id`, `inverse_json`, …) without moving `state`, with a fresh state seal
 * over the row as it will be — the undo paths' `result_json` writes and verify go through here. Lease columns are NOT
 * sealed through this door (no path trusts them as input) and are refused, as is any unknown column. ROUND 4: the row
 * is verified first (seal.js `verifyRow`); a row that does not verify is refused, never re-sealed.
 */
export async function sealColumns(db, id, patch) {
  const cols = Object.keys(patch);
  for (const c of cols) if (!PATCHABLE.has(c) || c === "lease_owner" || c === "lease_until") throw new Error(`not a sealed column: ${c}`);
  if (!cols.length) return false;
  const row = await get(db, id);
  if (!row) return false;
  if (!verifyRow(row).ok) { await refuseRow(db, row); return false; }
  return keyHolderWrite(row, async (generation) => {
    const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET ${cols.map((c) => `${c}=?`).join(",")}, state_seal=?, updated_at=? WHERE id=? AND state IS ?${PIN_SEALS}`, args: [...cols.map((c) => patch[c] ?? null), stateSealForPatch(row, patch, undefined, generation), now(), String(id), row.state ?? null, ...pinSeals(row)] });
    return res.rowsAffected === 1;
  });
}

/** Spec §5.6 order: the lowest-seq change whose earlier changes are ALL terminal, if it is in one of `states`. */
export async function nextApplicable(db, fileId, states = ["pending", "unknown_after_claim"]) {
  const rows = (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE file_id=? ORDER BY seq", args: [fileId] })).rows;
  for (const r of rows) { if (TERMINAL.has(r.state)) continue; return states.includes(r.state) ? r : null; } // an earlier non-terminal change blocks
  return null;
}

/** Files the close-time worker must look at (incl. live-applied changes not yet checked against the saved file). */
export async function filesWithWork(db) {
  return (await db.execute({ sql: "SELECT file_id, MIN(path) AS path FROM workspace_pending_changes WHERE state IN ('pending','unknown_after_claim','claimed_live') OR (state='applied_live' AND verified=0) GROUP BY file_id", args: [] })).rows;
}
/**
 * Is a close-time write still coming for this file? True for every non-terminal state except applied_live (the
 * plugin already wrote through the editor). The Word-compatibility repack skips such a file: the change's own write
 * goes through the write protocol, whose container is standard, so a separate version would be a second version for
 * one close — and a change that then fails must leave the person's saved file untouched.
 */
export async function awaitsWrite(db, fileId) {
  const states = STATES.filter((s) => !TERMINAL.has(s) && s !== "applied_live");
  const r = await db.execute({ sql: `SELECT 1 AS x FROM workspace_pending_changes WHERE file_id=? AND state IN (${states.map(() => "?").join(",")}) LIMIT 1`, args: [Number(fileId), ...states] });
  return r.rows.length > 0;
}
export async function byKey(db, key) { return (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE doc_key=? ORDER BY file_id, seq", args: [String(key)] })).rows; }

/** pending for more than 7 days → expired; returns the ids that this call expired. A row whose seals VERIFY but whose
 * sealed age is past retention is expired; a row that does NOT verify (a forged or rewritten `created_at` included) is
 * refused instead (`failed: unsealed`, never in the returned ids). */
export async function expireOld(db, at = now()) {
  const rows = (await db.execute({ sql: "SELECT id FROM workspace_pending_changes WHERE state='pending' AND created_at < ?", args: [at - EXPIRY_MS] })).rows;
  const out = [];
  for (const r of rows) if (await cas(db, r.id, "pending", "expired")) out.push(r.id);
  return out;
}
/** A live lease that ran out without an ack → unknown_after_claim (NOT pending: the edit may already be in the document). */
export async function releaseExpiredLeases(db, at = now()) {
  const rows = (await db.execute({ sql: "SELECT id FROM workspace_pending_changes WHERE state='claimed_live' AND lease_until < ?", args: [at] })).rows;
  for (const r of rows) await cas(db, r.id, "claimed_live", "unknown_after_claim");
}
/**
 * K5-I5: a crash between the PUT and the final CAS strands applying_close. Rows whose applier lease ran out (or that
 * carry none) become unknown_after_claim, so the postcondition decides; a row another applier still holds is never
 * taken. Runs at worker start and on every tick. Returns the ids it took — including a row it REFUSED, which is moved
 * to `failed: unsealed` instead, or to `expired` when only its sealed age was past retention (ROUND 4/5: a stranded
 * row the key holder cannot verify is never re-sealed).
 */
export async function recoverStranded(db, at = now()) {
  const expired = "state='applying_close' AND (lease_until IS NULL OR lease_until < ?)";
  const rows = (await db.execute({ sql: `SELECT id FROM workspace_pending_changes WHERE ${expired}`, args: [at] })).rows;
  const out = [];
  for (const r of rows) {
    const row = await get(db, r.id);
    if (!row) continue;
    if (!verifyRow(row).ok) { await refuseRow(db, row); out.push(String(row.id)); continue; }
    const patch = { lease_owner: null, lease_until: null };
    const took = await keyHolderWrite(row, async (generation) => {
      const state_seal = stateSealForPatch(row, patch, "unknown_after_claim", generation);
      const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET state='unknown_after_claim', lease_owner=NULL, lease_until=NULL, updated_at=?, state_seal=? WHERE id=? AND ${expired}${PIN_SEALS}`, args: [now(), state_seal, String(r.id), at, ...pinSeals(row)] });
      return res.rowsAffected === 1;
    });
    if (took) out.push(row.id);
  }
  return out;
}
/**
 * Paths are kept in step when a file is found again by id after a rename. The path IS inside the enqueue seal, so the
 * row is re-sealed — a renamed file's queued change stays replayable instead of being refused as rewritten (the state
 * seal covers the enqueue seal, so it is re-sealed too, over the NEW one).
 * ROUND 4: only a row that VERIFIES under its STORED path is re-sealed. A row that does not verify is refused
 * (`failed: unsealed`) and keeps its columns: this is the B1 bypass — a bot's unsealed row inserted for a real file_id,
 * with a path that sorts first and does not exist, used to be sealed here by the key holder.
 */
export async function setPath(db, fileId, path) {
  const rows = (await db.execute({ sql: "SELECT * FROM workspace_pending_changes WHERE file_id=?", args: [fileId] })).rows;
  for (const row of rows) {
    if (!verifyRow(row).ok) { await refuseRow(db, row); continue; }
    await keyHolderWrite(row, async (generation) => {
      const next = { ...row, path };
      let seal = null, state_seal = null;
      try { seal = sealFor(next); state_seal = stateSealFor(row, { seal }, { generation }); } catch { seal = null; state_seal = null; } // no key: fail closed (sealOk refuses it)
      const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET path=?, seal=?, state_seal=?, updated_at=? WHERE id=? AND path IS ?${PIN_SEALS}`, args: [path, seal, state_seal, now(), String(row.id), row.path ?? null, ...pinSeals(row)] });
      return res.rowsAffected === 1;
    });
  }
}
/**
 * R-LIVE verify: the saved file holds the change. ROUND 3: the write carries a fresh state seal, and the terminal
 * record gets the id BEFORE it (the row will never be pending again). ROUND 4: the row is verified first — the B2
 * bypass was here: a bot planted `inverse_json` and NULLed `state_seal`, the absent seal was read as "untouched", and
 * this write re-sealed the planted value as applied + verified. A row that does not verify is refused, never re-sealed.
 */
export async function markVerified(db, id) {
  const row = await get(db, id);
  if (!row || row.state !== "applied_live") return false;
  if (!verifyRow(row).ok) { await refuseRow(db, row); return false; }
  if (!noteTerminal(row.id).ok) return false;
  return keyHolderWrite(row, async (generation) => {
    const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET verified=1, updated_at=?, state_seal=? WHERE id=? AND state='applied_live'${PIN_SEALS}`, args: [now(), stateSealForPatch(row, { verified: 1 }, undefined, generation), String(id), ...pinSeals(row)] });
    return res.rowsAffected === 1;
  });
}
/**
 * Claim the undo of a live-applied change, once: sets result_json.undone_by while the row is still applied_live
 * and not yet undone. Returns true for the one caller that wins. ROUND 3: the write carries a fresh state seal over
 * the result_json it stores (the SQL guard is kept: the claim is still once-only). ROUND 4: the row is verified first;
 * a row that does not verify is refused, never re-sealed.
 */
export async function claimUndo(db, id, marker) {
  const row = await get(db, id);
  if (!row || row.state !== "applied_live") return false;
  if (!verifyRow(row).ok) { await refuseRow(db, row); return false; }
  const cur = resultOf(row);
  if (cur.undone_by !== undefined && cur.undone_by !== null) return false; // the same guard as the WHERE below
  const result_json = JSON.stringify({ ...cur, undone_by: marker });
  return keyHolderWrite(row, async (generation) => {
    const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET result_json=?, state_seal=?, updated_at=?
      WHERE id=? AND state='applied_live' AND json_extract(COALESCE(result_json,'{}'),'$.undone_by') IS NULL${PIN_SEALS}`, args: [result_json, stateSealForPatch(row, { result_json }, undefined, generation), now(), String(id), ...pinSeals(row)] });
    return res.rowsAffected === 1;
  });
}

/**
 * Give back an undo claim (only the caller's own marker): queueing the inverse failed, so undo may be retried.
 * ROUND 4: the row is verified first; a row that does not verify is refused, never re-sealed.
 */
export async function releaseUndo(db, id, marker) {
  const row = await get(db, id);
  if (!row) return false;
  if (!verifyRow(row).ok) { await refuseRow(db, row); return false; }
  const cur = resultOf(row);
  if (cur.undone_by === undefined || String(cur.undone_by) !== String(marker)) return false;
  const next = { ...cur }; delete next.undone_by;
  const result_json = JSON.stringify(next);
  return keyHolderWrite(row, async (generation) => {
    const res = await db.execute({ sql: `UPDATE workspace_pending_changes SET result_json=?, state_seal=?, updated_at=?
      WHERE id=? AND state IS ? AND json_extract(COALESCE(result_json,'{}'),'$.undone_by')=?${PIN_SEALS}`, args: [result_json, stateSealForPatch(row, { result_json }, undefined, generation), now(), String(id), row.state ?? null, marker, ...pinSeals(row)] });
    return res.rowsAffected === 1;
  });
}

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
export const resultOf = (r) => parse(r?.result_json, {});
export const argsOf = (r) => parse(r?.args_json, {});
export const preOf = (r) => parse(r?.precondition_json, null);
export const actorOf = (r) => parse(r?.actor_json, null);
export const publicRow = (r) => ({
  ...resultOf(r),
  change_id: r.id, path: r.path, file_id: Number(r.file_id), tool: r.tool, state: r.state, open_by: parse(r.open_by_json, []),
  version_id: r.version_id || null, ...(r.state === "applied_live" ? { verified: Number(r.verified) === 1 } : {}),
  requested_by: r.requested_by || null, created: new Date(Number(r.created_at)).toISOString(), updated: new Date(Number(r.updated_at)).toISOString(),
});
export const notPending = () => new WsError("not_pending", "That change is no longer pending (it was applied, failed, expired or cancelled).");
export const noSuchChange = () => new WsError("not_found", "No queued change with that change_id on this Crow.");
