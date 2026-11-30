/**
 * Staged sends (spec §12.3): the operator's Send, Edit and Not now on a bot's Gmail draft, and the
 * one fixed line the bot learns afterwards.
 *
 * The routes in routes/perch-interactive-api.js are thin on purpose: owner check, body parser, HTTP
 * mapping. Every decision — and every write — is here, so the same send/edit/discard can be tested
 * without an HTTP server.
 *
 * SEND is claimed before anything leaves. `claimSend(db, id, postedHash)` is one compare-and-set on
 * (state, content_hash): of two racing taps (a double tap, two devices) exactly one takes the row,
 * so exactly one `drafts.send` is issued, and a snapshot the operator did not see can never be
 * claimed. Only then is the provider's draft re-read:
 *   - unreadable (404) → `failed`, "This draft is gone from Gmail";
 *   - a shape we cannot rebuild (an attachment, a Reply-To, an unclean address) → `failed`,
 *     "This draft can only be sent from Gmail";
 *   - a different canonical hash → nothing is sent; the card's row is REPLACED with the provider's
 *     own snapshot and the answer is `changed` plus the new row's id and hash, so the operator
 *     reviews the text Gmail actually holds (see sendStaged).
 * What actually leaves is rebuilt from the ROW's approved snapshot (gmail-client.js `sendDraft`),
 * never from the provider's stored draft, so even a bot edit that raced this read cannot ride along.
 *
 * THE TAP IS BOUND TO THE ROW AS SHOWN. crow.db is writable by a contained bot, so no column is
 * trusted to say what was approved: the card's hash is `approvalHash` (canonical.js) computed from
 * the row it renders (the snapshot, the credential reference, the provider draft id and the provider
 * thread id), and the send (1) refuses a row that does not hash to the posted value before it claims,
 * (2) RE-READS the row after the claim and refuses again unless the re-read row hashes to the posted
 * value, and (3) sends exactly that re-read snapshot with a client made from that re-read,
 * canonicalised credential reference. A refusal leaves the row `failed` with SEND_FAILED.tampered,
 * so the operator sees the row as it now is and has to tap again; it is never re-staged around the
 * new text. A Gmail draft that differs from the approved snapshot keeps the `changed` answer below:
 * the replacement row has a new hash and needs a new tap.
 * A row with no credential reference ("Open in Gmail to send") is never sent and never edited: Crow
 * cannot name the account, and guessing one would send from the wrong inbox.
 *
 * EDIT validates and canonicalises the posted { to, cc, bcc, subject, body }, rewrites the provider
 * draft, and only then replaces the row (store.replaceWith: the old row becomes `replaced`,
 * atomically). Each posted address field is an ARRAY of single clean addresses (`parseSingleAddressList`):
 * a display name, a group, a second address or a CR/LF refuses the whole edit with `bad_address` and
 * changes nothing, provider included. An edit also refuses a draft the provider holds in a shape we
 * cannot rebuild (`open_in_gmail`): rewriting that draft would silently drop an attachment.
 *
 * An edit takes a short claim of its own first (store.claimEdit bumps `updated_at`) and every write it
 * makes afterwards is a CAS on that stamp. It is NOT a send: nothing it does may leave `sending`, and
 * a send that claims the row while the edit is waiting on the provider wins — the edit then answers
 * `changed` and writes nothing, so a failed `updateDraft` can never reopen a row whose send is in
 * flight (which would let the operator's next tap send twice).
 *
 * The bot is told through a fixed line per session, queued here and claimed by the Perch /message
 * route after the card-offer and password lines (the same in-memory, taken-once queue as
 * secrets/request-store.js's notes). A bridge or job row has no chat to tell — its `sessionId` is
 * null — and its note is dropped there (see queueNote: a known deviation, not an oversight).
 *
 * Nothing in this file puts a body, an address or a subject in a response, a log line, an audit row
 * or a note. The bot learns a recipient COUNT and the provider's message id; the audit row carries
 * the staged id, the channel and the state.
 */
import { auditLog } from "../../db.js";
import {
  approvalHash, canonicalCredRef, canonicalSnapshot, contentHash, findPlaceholders, isCanonicalSnapshot, parseAddressList,
  parseSingleAddressList,
} from "./canonical.js";
import { createGmailClient } from "./gmail-client.js";
import { newRecipients } from "./new-recipients.js";
import {
  claimEdit, claimSend, discard, failEdit, getStaged, listStaged, reconcileStale, replaceWith,
  settle,
} from "./store.js";

/** The operator-facing reason a send failed, per provider outcome. Never derived from a provider body. */
export const SEND_FAILED = Object.freeze({
  gone: "This draft is gone from Gmail",
  unfaithful: "This draft can only be sent from Gmail",
  auth: "Gmail did not accept the credential for this draft",
  rate: "Gmail is rate limiting sends; try again shortly",
  other: "Gmail could not send this draft",
  // Not a provider code: an interrupted send whose draft is no longer there (Gmail deletes a sent
  // draft), so it was sent from elsewhere or deleted by hand — and there is no message id either way.
  sentOrDeleted: "Sent or deleted in Gmail",
  // Not a provider code: the row no longer hashes to what the operator approved (something wrote
  // its snapshot, account or draft/thread id after the card was shown). Nothing was sent.
  tampered: "Content changed after approval; review it again",
  // Not a provider code: the stored snapshot is not in the one form the store writes (a string
  // address field, a display name, two addresses in one entry), so what the card shows could differ
  // from what would be sent. Never repaired, never sent.
  malformed: "This draft is stored in a form Crow can't show faithfully; send it from Gmail",
  // The Gmail draft is in another conversation than the one the card was approved for.
  thread: "This draft moved to another conversation in Gmail; send it from Gmail",
  // Shown instead of any stored reason that is not one of these fixed lines (a bot can write
  // `fail_reason`, and the card never renders text it did not choose).
  needsReview: "This draft needs a review before it can be sent",
});

/** The reasons a card may show, exactly as written above. Anything else is SEND_FAILED.needsReview. */
const KNOWN_FAIL_REASONS = new Set(Object.values(SEND_FAILED));

/** A stored fail reason as the card may show it: one of the fixed lines, never other text. */
export function shownFailReason(reason) {
  if (reason == null) return null;
  return KNOWN_FAIL_REASONS.has(String(reason)) ? String(reason) : SEND_FAILED.needsReview;
}

/**
 * Can Crow send (or edit) this row at all? Only a Gmail row whose credential reference names its
 * server, role AND operator file (`source`: the two-file fallback in cred-ref.js is never used for a
 * send), whose provider thread is known (a send never adopts whatever thread the draft is in now),
 * and whose stored snapshot is already canonical (so the card shows exactly what goes out).
 */
export function sendableRow(row) {
  if (!row || row.channel !== "gmail") return false;
  const ref = canonicalCredRef(row.credRef);
  if (!ref || ref.source == null) return false;
  if (row.providerThreadId == null || String(row.providerThreadId) === "") return false;
  return isCanonicalSnapshot(row.snapshot);
}

/**
 * A `sending` row older than this was interrupted (the gateway or the provider died mid-send). Ten
 * minutes, well above a whole send's timeout budget (three 20 s HTTP calls: token, read, send): a
 * send that is merely slow is still a send, and putting it back on the card would let the operator
 * tap Send a second time.
 */
export const STALE_SENDING_MS = 10 * 60 * 1000;

/** At most this many interrupted sends are re-read per list request. */
const RECONCILE_MAX = 20;

/**
 * How old a `staged` row must be before its draft is re-read at all, and how often each row is
 * re-read afterwards. A draft the operator sent or deleted IN GMAIL never goes through Claim, so
 * without this its card would stay "waiting for your yes" for ever.
 */
export const DRAFT_CHECK_MS = 60 * 60 * 1000;
/** At most this many rows are re-read per list request (each one is a Gmail call). */
const DRAFT_CHECK_MAX = 5;

/** A queued note nobody claimed (the chat was never used again) is dropped after a day. */
export const STAGED_NOTE_TTL_MS = 24 * 60 * 60 * 1000;

/** The fixed lines a bot can be told about its draft. Never bot text, never an address. */
export const STAGED_NOTES = Object.freeze({
  edited: "The operator edited your draft before sending.",
  discarded: "The operator discarded your draft.",
});

/** The "sent" line: the recipient count and the provider message id, and nothing else. */
export function stagedSentNote(snapshot, messageId) {
  const n = recipientCount(snapshot);
  const tail = messageId ? ` (message ${String(messageId)})` : "";
  return `The operator sent your draft to ${n} recipients${tail}.`;
}

/** Distinct recipients across to/cc/bcc (a bcc is a recipient of the message all the same). */
function recipientCount(snapshot) {
  const all = new Set([
    ...parseAddressList(snapshot?.to),
    ...parseAddressList(snapshot?.cc),
    ...parseAddressList(snapshot?.bcc),
  ]);
  return all.size;
}

/* ------------------------------------------------------------------ notes */

const notes = new Map(); // sessionId -> [{ line, at }]
let noteClock = () => Date.now();

/** Store a session's queue, evicting the entry when nothing is left in it: a chat that had one note
 *  and took it must not keep an empty array for the life of the process. */
function setNotes(sid, list) {
  if (list.length) notes.set(sid, list);
  else notes.delete(sid);
}

/** Queue one fixed line for a session's next turn. */
export function addStagedNote(sessionId, line) {
  const sid = sessionId == null ? "" : String(sessionId);
  if (!sid || !line) return;
  const at = noteClock();
  const list = (notes.get(sid) || []).filter((n) => at - n.at <= STAGED_NOTE_TTL_MS);
  list.push({ line: String(line), at });
  setNotes(sid, list);
}

/** The session's queued lines, removed as they are taken: each goes out once. */
export function claimStagedNotes(sessionId) {
  const sid = String(sessionId);
  const list = notes.get(sid) || [];
  setNotes(sid, []);
  const at = noteClock();
  return list.filter((n) => at - n.at <= STAGED_NOTE_TTL_MS).map((n) => n.line);
}

/** Hand lines back (the turn they were taken for never started), ahead of any newer ones. */
export function returnStagedNotes(sessionId, lines) {
  if (!Array.isArray(lines) || !lines.length) return;
  const sid = String(sessionId);
  const at = noteClock();
  setNotes(sid, [...lines.map((line) => ({ line: String(line), at })), ...(notes.get(sid) || [])]);
}

/** Test seams. */
export function _setStagedNoteClockForTest(fn) { noteClock = typeof fn === "function" ? fn : () => Date.now(); }
export function _resetStagedNotesForTest() { notes.clear(); noteClock = () => Date.now(); }
/** The raw queue for a session (null when nothing is queued), so a test can prove eviction. */
export function _stagedNotesForTest(sessionId) {
  const list = notes.get(String(sessionId));
  return list ? list.map((n) => ({ ...n })) : null;
}

/**
 * Queue a note for the row's own chat. A bridge or job row (`sessionId` null) has no chat here: its
 * note is DROPPED, by design and knowingly — a known deviation from the spec, which wants the bot
 * told on its next turn in that thread. Those runs live in another process (the pi bridge, or a
 * job), and this queue is the gateway's memory, so nothing here could ever reach them; the card
 * (and its notification) is the record for those rows. Closing the gap means a durable queue the
 * bridge also reads, which is not this task.
 */
function queueNote(row, line) {
  if (!row || row.sessionId == null) return;
  addStagedNote(row.sessionId, line);
}

/* -------------------------------------------------------------- gmail seam */

/**
 * The Gmail client for a row's credential, or null when there is none.
 * `factory` is the route's test seam — `(credRef) => client`; without one the real client (token
 * file resolved from operator config through cred-ref.js) is used.
 */
export function gmailClientFor(credRef, factory = null) {
  if (credRef == null) return null;
  try {
    if (typeof factory === "function") return factory(credRef) || null;
    return createGmailClient({ credRef });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ audit */

/** One audit row: the staged id, the channel and the state. Nothing else is recorded anywhere. */
async function audit(db, event, row, state, injected) {
  const write = typeof injected === "function" ? injected : auditLog;
  await write(db, event, { details: { staged_id: row.id, channel: row.channel, state } });
}

/* ------------------------------------------------------------------- send */

/**
 * `settle` is a compare-and-set: false means the row moved on under us (a second tap, a sweeper, a
 * retry). It is never silent — the line is fixed (`[staged] settle lost <id>`) and carries nothing
 * of the draft. The caller still answers what actually happened: a message that was sent WAS sent.
 */
async function settleRow(db, id, opts) {
  const ok = await settle(db, id, opts);
  if (!ok) console.warn("[staged] settle lost " + String(id));
  return ok;
}

/** The fixed reason for a provider failure (a GmailError code, or "other" for anything else). */
function reasonFor(err) {
  const code = err && typeof err.code === "string" ? err.code : "other";
  return Object.hasOwn(SEND_FAILED, code) ? SEND_FAILED[code] : SEND_FAILED.other;
}

/** Settle the claimed row `failed` with a fixed reason, audit it, and report it to the caller. */
async function failSend(db, row, reason, auditFn, err = null) {
  await settleRow(db, row.id, { state: "failed", failReason: reason });
  if (err && err.name !== "GmailError") {
    // A non-provider error could carry anything; log its class only (never its message).
    console.warn("[staged] send failed: " + (err.name || "Error"));
  }
  await audit(db, "staged_send", row, "failed", auditFn);
  return { outcome: "failed", failReason: reason };
}

/**
 * Send the staged draft exactly once, for the snapshot whose hash the operator approved.
 *
 * Answers (all fixed strings, no draft content):
 *   { outcome: "sent", messageId, recipients }
 *   { outcome: "failed", failReason }
 *   { outcome: "changed", id?, contentHash? }   the provider's draft is not what the card showed (or
 *                                 the claim was lost to an older snapshot). When the draft is one we
 *                                 can rebuild, the card's row is REPLACED with the provider's own
 *                                 snapshot + hash and this answer carries the new row's id and hash,
 *                                 so the operator reviews the new text.
 *                                 The same answer, naming the SAME row, when the row no longer
 *                                 hashes to the posted approval (it is left `failed` with
 *                                 SEND_FAILED.tampered and nothing is sent).
 *   { outcome: "already_sent" }   the row is `sending`/`sent` already
 *   { outcome: "placeholders" }   unfilled `[brackets]` in the stored snapshot: refused server-side
 *   { outcome: "open_in_gmail" }  no credential reference: Crow cannot send it
 *   { outcome: "unsupported_channel" }  the row is not a Gmail draft (nothing else ships yet)
 *   { outcome: "not_found" }
 *
 * `gmail` is the client factory seam (credRef → client); `audit` replaces auditLog.
 */
export async function sendStaged(db, id, postedHash, { gmail = null, audit: auditFn = null } = {}) {
  const row = await getStaged(db, id);
  if (!row) return { outcome: "not_found" };
  // Gmail is the only channel this client can rebuild and send. A row of another channel is not a
  // draft Crow knows how to claim; refusing it is the honest answer, not a guess.
  if (row.channel !== "gmail") return { outcome: "unsupported_channel" };
  // "Open in Gmail to send": the recorder could not name the account (an unreadable credential, a
  // failed re-read, a draft we cannot rebuild). Nothing here may move such a row.
  // A reference with no `source`, or a row that names no thread, is also "Open in Gmail" (see
  // sendableRow); a non-canonical snapshot is refused below, where the operator sees it.
  const ref = canonicalCredRef(row.credRef);
  if (!ref || ref.source == null || row.providerThreadId == null) return { outcome: "open_in_gmail" };
  if (row.state === "sent" || row.state === "sending") return { outcome: "already_sent" };
  const posted = postedHash == null ? "" : String(postedHash);
  if (!posted) return { outcome: "changed" };
  if (!isCanonicalSnapshot(row.snapshot)) return await refuseRow(db, row, ["staged", "failed"], SEND_FAILED.malformed, auditFn);

  // 1. The row must still be what the operator was shown. A row's snapshot, account and provider
  // ids never change in place (an edit or a "changed" answer makes a NEW row), so an open row that
  // no longer hashes to the posted value was written by something else: fail it where the operator
  // sees it. One exception, which sends nothing: a card rendered before the approval hash existed
  // posts the snapshot-only hash of this very snapshot, and is told "changed" (same id, the new
  // hash) so it re-renders and asks for a fresh tap.
  if (approvalHash(row) !== posted) {
    if (posted === contentHash(row.snapshot)) return { outcome: "changed", id: row.id, contentHash: approvalHash(row) };
    return await refuseTampered(db, row, ["staged", "failed"], auditFn);
  }

  // 2. The placeholder rule enforced on the RECORD, not only in the card: a client that re-enables
  // a disabled button cannot send `[Client Name]` to anyone.
  if (findPlaceholders(row.snapshot).length) return { outcome: "placeholders" };

  // 3. One claim wins (a CAS on the row's state and the content_hash it was read with).
  if (!(await claimSend(db, id, row.contentHash))) {
    const now = await getStaged(db, id);
    const state = now ? now.state : null;
    return { outcome: state === "sent" || state === "sending" ? "already_sent" : "changed" };
  }

  // 4. RE-READ after the claim: everything below uses this row, and only if it is still exactly what
  // the operator approved (a write that landed between the first read and the claim, or after the
  // claim, is caught here). The column must agree too; a row staged before the approval hash carries
  // the snapshot-only hash of the same, verified snapshot.
  const fresh = await getStaged(db, id);
  if (!fresh || fresh.state !== "sending" || approvalHash(fresh) !== posted || !sendableRow(fresh)
      || (fresh.contentHash !== posted && fresh.contentHash !== contentHash(fresh.snapshot))) {
    return await refuseTampered(db, fresh || row, ["sending"], auditFn);
  }
  const credRef = sendCredRef(fresh.credRef);

  const client = gmailClientFor(credRef, gmail);
  if (!client) {
    // The claim was taken and nothing was sent: put the row back exactly where it was.
    await settleRow(db, id, { state: "staged" });
    return { outcome: "open_in_gmail" };
  }

  try {
    // 5. What does the provider hold NOW?
    const draft = await client.getDraft(fresh.providerDraftId);
    if (draft.faithful === false) return await failSend(db, fresh, SEND_FAILED.unfaithful, auditFn);
    // The draft must still be in the conversation the card was approved for (gmail-client.js
    // `sendDraft` checks the same again on its own read).
    if (draft.threadId == null || String(draft.threadId) !== String(fresh.providerThreadId)) {
      return await failSend(db, fresh, SEND_FAILED.thread, auditFn);
    }
    if (contentHash(draft.snapshot) !== contentHash(fresh.snapshot)) {
      // The bot (or the operator, in Gmail) changed it after the card was shown. Nothing was sent,
      // and the card goes back to review, but around the NEW text, not the stale one: the row is
      // replaced with what Gmail holds now (the verified account and thread are passed on, the
      // session and card are kept), and the answer names the new row so the client re-renders it.
      // The new row has a new hash, so nothing goes out until the operator taps it. A replacement
      // that loses the race (the row moved on) is simply "changed" with no new row.
      await settleRow(db, id, { state: "staged" });
      let newId = null;
      try {
        newId = await replaceWith(db, id, {
          providerDraftId: fresh.providerDraftId,
          providerThreadId: fresh.providerThreadId,
          credRef,
          snapshot: draft.snapshot,
        });
      } catch (err) {
        if (!err || err.code !== "not_replaceable") throw err;
      }
      const next = newId ? await getStaged(db, newId) : null;
      return { outcome: "changed", id: next ? next.id : null, contentHash: next ? approvalHash(next) : null };
    }

    // 6. Send the approved snapshot: the client rebuilds the message from the verified re-read row,
    // never from Gmail.
    const sent = await client.sendDraft(fresh.providerDraftId, { snapshot: fresh.snapshot, threadId: fresh.providerThreadId });
    const messageId = sent && sent.messageId != null ? String(sent.messageId) : null;
    // A lost settle does not unsend anything: the message left, so the answer is "sent" either way
    // (the row it lost to is logged, and the note still reaches the bot).
    await settleRow(db, id, { state: "sent", providerMessageId: messageId });
    queueNote(fresh, stagedSentNote(fresh.snapshot, messageId));
    await audit(db, "staged_send", fresh, "sent", auditFn);
    return { outcome: "sent", messageId, recipients: recipientCount(fresh.snapshot) };
  } catch (err) {
    // 7. Every provider failure ends the row `failed` with a fixed reason and stays retryable. A
    // failure after the request reached Gmail is indistinguishable from one before it; a retry is
    // the operator's call, and `reconcileStale` settles the interrupted rows (a sent draft is gone,
    // so a retry's re-read is a 404, never a second send).
    return await failSend(db, fresh, reasonFor(err), auditFn, err);
  }
}

/** The credential reference a send uses: the three canonical keys only (what approvalHash covers). */
function sendCredRef(ref) {
  const c = canonicalCredRef(ref);
  if (!c) return null;
  return c.source ? { server: c.server, role: c.role, source: c.source } : { server: c.server, role: c.role };
}

/**
 * The row no longer hashes to what the operator approved: nothing is sent, and the row is settled
 * `failed` with the fixed tamper reason (only from the given states: a row that already moved on is
 * left as it is). The answer is `changed` naming the SAME row and the hash of what it holds now, so
 * both card clients re-read it and show its current content, the `failed` state and the reason: the
 * operator sees what was written and has to tap again. The log line and the audit row carry the
 * staged id only.
 */
async function refuseTampered(db, row, from, auditFn) {
  return refuseRow(db, row, from, SEND_FAILED.tampered, auditFn);
}

/** `refuseTampered` with the fixed reason named (the tamper line, or SEND_FAILED.malformed). */
async function refuseRow(db, row, from, reason, auditFn) {
  console.warn("[staged] send refused (" + (reason === SEND_FAILED.malformed ? "malformed" : "changed after approval") + "): " + String(row.id));
  if (from.includes(row.state) && (await settle(db, row.id, { state: "failed", failReason: reason }))) {
    await audit(db, "staged_send", row, "failed", auditFn);
  }
  const now = await getStaged(db, row.id);
  return { outcome: "changed", id: now ? now.id : null, contentHash: now ? approvalHash(now) : null };
}

/* ------------------------------------------------------------------- edit */

/** The states an edit starts from (the same two a send claim starts from). */
const EDITABLE = Object.freeze(["staged", "failed"]);

/**
 * The edit's honest failure: write it only if the row is still the one this edit claimed, and audit
 * it only if the write landed. A refused write means a send took the row while the edit was away —
 * the edit is over, nothing was written, and the card must re-read the row (`changed`).
 */
async function failEdited(db, row, at, reason, auditFn) {
  if (!(await failEdit(db, row.id, { at, failReason: reason }))) return { outcome: "changed" };
  await audit(db, "staged_edit", row, "failed", auditFn);
  return { outcome: "failed", failReason: reason };
}

/**
 * Rewrite the draft from the operator's edit, then replace the row.
 *
 * Answers:
 *   { outcome: "edited", id, contentHash, state }   the NEW row's id and hash
 *   { outcome: "failed", failReason }               the provider refused the read or the update
 *                                                   (the row is `failed`, still editable)
 *   { outcome: "bad_address" }                      an address field is not an array of single clean
 *                                                   addresses (nothing written, provider included)
 *   { outcome: "not_editable" }                     the row is sent, replaced or discarded
 *   { outcome: "changed" }                          the row was claimed for a send mid-edit, the
 *                                                   edit named no hash, or the row no longer hashes
 *                                                   to the one posted (then it is left `failed`
 *                                                   with SEND_FAILED.tampered): nothing was written
 *
 * An edit is bound to the row as shown, exactly like a send: `content_hash` is the card's
 * `approvalHash`, the row is checked against it before the edit's claim and RE-READ and checked
 * again after it, and the provider read, the rewrite and the replacement all use that verified
 * re-read row's account, draft and thread, passed explicitly (never copied by replaceWith).
 *   { outcome: "open_in_gmail" } | { outcome: "not_found" }
 *
 * `open_in_gmail` also covers a current draft we cannot rebuild faithfully (an attachment, a
 * Reply-To): rewriting it from an edit would drop what the operator never saw in the card.
 */
export async function editStaged(db, id, posted = {}, { gmail = null, audit: auditFn = null } = {}) {
  const row = await getStaged(db, id);
  if (!row) return { outcome: "not_found" };
  if (row.credRef == null) return { outcome: "open_in_gmail" };
  if (!EDITABLE.includes(row.state)) return { outcome: "not_editable" };
  if (!sendableRow(row)) return { outcome: "open_in_gmail" };

  const body = posted && typeof posted === "object" && !Array.isArray(posted) ? posted : {};
  const shown = typeof body.content_hash === "string" ? body.content_hash : "";
  // The edit names the row it was shown. No hash: a client that cannot say which row, so nothing is
  // written. A hash this row no longer matches: something else wrote it, and it is failed where the
  // operator sees it, exactly as a send would leave it.
  if (!shown) return { outcome: "changed" };
  if (approvalHash(row) !== shown) return await refuseTampered(db, row, EDITABLE, auditFn);

  // Every address must be ONE clean addr-spec before anything is written: the card posts one entry
  // per address, so a display name, a group (`Team: a@x;`), a second address, a CR/LF or any other
  // control character is a client we cannot trust to have shown the operator who this goes to, and
  // the whole edit is refused — Gmail and the row both unchanged.
  const to = parseSingleAddressList(body.to);
  const cc = body.cc == null ? [] : parseSingleAddressList(body.cc);
  const bcc = body.bcc == null ? [] : parseSingleAddressList(body.bcc);
  if (!to || !cc || !bcc || !to.length) return { outcome: "bad_address" };
  const snapshot = canonicalSnapshot({ to, cc, bcc, subject: body.subject, body: body.body });

  // The edit's own claim — NOT a send's (`claimEdit` never touches `state`). From here every write
  // is a CAS on `editAt`, so a send that claims the row while the provider is answering wins.
  const editAt = await claimEdit(db, id);
  if (editAt == null) return { outcome: "changed" };

  // RE-READ after the claim, and use only that row, verified against the hash the operator was shown.
  const fresh = await getStaged(db, id);
  if (!fresh || !EDITABLE.includes(fresh.state) || approvalHash(fresh) !== shown || !sendableRow(fresh)) {
    return await failEdited(db, fresh || row, editAt, SEND_FAILED.tampered, auditFn);
  }
  const credRef = sendCredRef(fresh.credRef);
  const client = gmailClientFor(credRef, gmail);
  if (!client) return { outcome: "open_in_gmail" };

  let current;
  try {
    current = await client.getDraft(fresh.providerDraftId);
  } catch (err) {
    return await failEdited(db, fresh, editAt, reasonFor(err), auditFn);
  }
  // An attachment (or a shape we cannot rebuild) is the operator's to keep: an edit rebuilds the
  // whole message from the card's five fields, so rewriting this draft would silently drop it.
  if (current.faithful === false) return { outcome: "open_in_gmail" };
  if (current.threadId == null || String(current.threadId) !== String(fresh.providerThreadId)) {
    return await failEdited(db, fresh, editAt, SEND_FAILED.thread, auditFn);
  }

  try {
    await client.updateDraft(fresh.providerDraftId, snapshot);
  } catch (err) {
    const reason = reasonFor(err);
    // The row keeps its old snapshot (the operator can retry the edit); `failed` is still editable
    // and still claimable, so nothing is lost either way.
    return await failEdited(db, fresh, editAt, reason, auditFn);
  }

  let newId;
  try {
    // The new row keeps the session/card/bot; the account, draft and thread are the VERIFIED ones,
    // passed explicitly so nothing written after the check is copied across.
    newId = await replaceWith(db, id, {
      providerDraftId: fresh.providerDraftId,
      providerThreadId: fresh.providerThreadId,
      credRef,
      snapshot,
    });
  } catch (err) {
    // A send claimed the row between the check and here: the message that goes out is still the
    // row's own approved snapshot, never this edit. Nothing was replaced.
    if (err && err.code === "not_replaceable") return { outcome: "changed" };
    throw err;
  }

  const next = await getStaged(db, newId);
  queueNote(fresh, STAGED_NOTES.edited);
  await audit(db, "staged_edit", { id: newId, channel: fresh.channel }, "staged", auditFn);
  return {
    outcome: "edited",
    id: newId,
    contentHash: next ? approvalHash(next) : null,
    state: next ? next.state : "staged",
  };
}

/* ---------------------------------------------------------------- discard */

/** "Not now": `staged`/`failed` → `discarded`. A row that already went (or never existed) is `changed`. */
export async function discardStaged(db, id, { audit: auditFn = null } = {}) {
  const row = await getStaged(db, id);
  if (!row) return { outcome: "not_found" };
  if (!(await discard(db, id))) return { outcome: "changed" };
  queueNote(row, STAGED_NOTES.discarded);
  await audit(db, "staged_discard", row, "discarded", auditFn);
  return { outcome: "discarded" };
}

/* ------------------------------------------------------------------- list */

/**
 * Settle the `sending` rows a crash left behind, before the card answers. A row that is still
 * readable went nowhere (the claim never reached `drafts.send`), so it goes back to `staged` for
 * review; a 404 means the draft was sent (Gmail deletes a sent draft) or deleted by hand, and there
 * is no message id either way. A row we cannot read at all (auth, network) is left alone — its
 * `updated_at` is not touched, so the very next list read tries it again.
 *
 * Every settle here is a CAS on the stamp this function READ (`expectedUpdatedAt`): a row that was
 * touched since — a claim settled, the operator's retry claimed it again — is left alone. Only a
 * row nothing has touched for `STALE_SENDING_MS` is ever a candidate, so a send still in flight is
 * never put back on the card (which is what would let it be sent a second time).
 */
async function reconcileInterrupted(db, { gmail, now }) {
  let ids;
  try {
    ids = await reconcileStale(db, { olderThanMs: STALE_SENDING_MS, now });
  } catch {
    return; // a locked DB never blocks the card
  }
  for (const id of ids.slice(0, RECONCILE_MAX)) {
    try {
      const row = await getStaged(db, id);
      if (!row || row.state !== "sending") continue;
      const client = gmailClientFor(row.credRef, gmail);
      if (!client) continue;
      try {
        await client.getDraft(row.providerDraftId);
      } catch (err) {
        if (err && err.code === "gone") {
          await settleRow(db, id, { state: "failed", failReason: SEND_FAILED.sentOrDeleted, expectedUpdatedAt: row.updatedAt });
        }
        continue;
      }
      await settleRow(db, id, { state: "staged", expectedUpdatedAt: row.updatedAt });
    } catch { /* one row's problem never blocks the list */ }
  }
}

/**
 * The last time each open row's draft was re-read (in memory: a re-read is a provider call, and the
 * table has no column for it). A row that settles leaves the map on the next read that finds it
 * gone; the map is bounded by the same cap the sweep applies.
 */
const draftCheckedAt = new Map();

/** Test seam: forget every "already checked" stamp (the clock is the caller's `now`). */
export function _resetDraftChecksForTest() { draftCheckedAt.clear(); }

/**
 * A `staged` row the operator may have sent or deleted IN GMAIL: re-read its draft, at most once an
 * hour per row, and settle it `failed` on a 404 ("Sent or deleted in Gmail") — there is no message
 * id either way, and Gmail deletes a draft once it is sent, so a retry's re-read is the same 404
 * and never a second send. Anything else is left exactly as it was: a draft we can still read is
 * still waiting (if its text moved, the send route's own re-read answers "the draft changed"), and
 * an auth/network failure is retried an hour later rather than guessed at.
 *
 * Returns the row it should now be read as (the same object when nothing changed).
 */
async function recheckDraft(db, row, { gmail, now }) {
  if (!row || row.state !== "staged" || row.credRef == null) return row;
  if (Number(now) - row.updatedAt < DRAFT_CHECK_MS) return row;
  const checked = draftCheckedAt.get(row.id);
  if (checked != null && Number(now) - checked < DRAFT_CHECK_MS) return row;
  draftCheckedAt.set(row.id, Number(now));
  const client = gmailClientFor(row.credRef, gmail);
  if (!client) return row;
  try {
    await client.getDraft(row.providerDraftId);
    return row;
  } catch (err) {
    if (!err || err.code !== "gone") return row;
    try {
      const ok = await settleRow(db, row.id, { state: "failed", failReason: SEND_FAILED.sentOrDeleted, expectedUpdatedAt: row.updatedAt });
      // A lost settle means the row moved on under us (a send claimed it, a retry): read it as it
      // is now, not as this re-read found it.
      return ok ? { ...row, state: "failed", failReason: SEND_FAILED.sentOrDeleted } : row;
    } catch {
      return row; // a locked DB never blocks the card
    }
  }
}

/** The same sweep over a list, oldest rows first, at most DRAFT_CHECK_MAX of them per read. */
async function recheckDrafts(db, rows, { gmail, now }) {
  // Filter on the hourly stamp BEFORE the cap, so a session with many old drafts reaches all of
  // them over time instead of re-picking the same five; the least recently checked go first.
  const due = rows
    .filter((r) => r && r.state === "staged" && r.credRef != null && Number(now) - r.updatedAt >= DRAFT_CHECK_MS)
    .filter((r) => { const c = draftCheckedAt.get(r.id); return c == null || Number(now) - c >= DRAFT_CHECK_MS; })
    .sort((x, y) => (draftCheckedAt.get(x.id) ?? 0) - (draftCheckedAt.get(y.id) ?? 0));
  if (!due.length) return rows;
  const checked = new Map();
  for (const row of due.slice(0, DRAFT_CHECK_MAX)) checked.set(row.id, await recheckDraft(db, row, { gmail, now }));
  return rows.map((r) => checked.get(r.id) || r);
}

/**
 * The session's open rows (staged/sending/failed) as the card reads them:
 * `{ id, state, snapshot, contentHash, placeholders, newRecipients, sendable, failReason, tainted,
 *    caution, account, providerDraftId }`.
 * Never `raw`, never the credential reference, never a token path. `providerDraftId` is here
 * because the card's "Open in Gmail to send" link needs it (a Gmail draft id, not a secret); the
 * client validates it before it can reach a URL.
 *
 * The new-recipient hint comes from Gmail's sent mail only, through the gateway's own client, and is
 * cached in THIS process (never read back from the bot-writable `new_recipients` column); a search
 * that cannot be made flags every recipient (see cardItem).
 */
export async function listStagedForSession(db, sessionId, { gmail = null, now = Date.now() } = {}) {
  await reconcileInterrupted(db, { gmail, now });
  const rows = await recheckDrafts(db, await listStaged(db, { sessionId: String(sessionId) }), { gmail, now });
  const items = [];
  for (const row of rows) items.push(await cardItem(db, row, { gmail }));
  return items;
}

/**
 * The new-recipient answers this process has had from Gmail, per row and recipient set. Kept here,
 * never in `staged_sends.new_recipients`: that column is bot-writable, and a bot that wrote `[]`
 * there would hide the hint. Bounded; the oldest answer goes first.
 */
const newRecipientCache = new Map();
const NEW_RECIPIENT_CACHE_MAX = 500;

/**
 * When each account's sent-mail search last FAILED (an outage, a revoked token). For a short while
 * after that no search is made for that account and every recipient is flagged, so a card that is
 * re-read in a loop never turns an outage into a Gmail query per address per read.
 */
const searchFailedAt = new Map();
export const NEW_RECIPIENT_FAILURE_BACKOFF_MS = 60 * 1000;
let hintClock = () => Date.now();

/** Test seams: forget every cached answer and failure; set the clock the back-off reads. */
export function _resetNewRecipientCacheForTest() { newRecipientCache.clear(); searchFailedAt.clear(); hintClock = () => Date.now(); }
export function _setNewRecipientClockForTest(fn) { hintClock = typeof fn === "function" ? fn : () => Date.now(); }

/** One account's key: the canonical reference (server, role, source), never a token path. */
function accountKey(ref) {
  return JSON.stringify(canonicalCredRef(ref));
}

/** Every distinct address the snapshot sends to, sorted. */
function allRecipients(snapshot) {
  return [...new Set([...snapshot.to, ...snapshot.cc, ...snapshot.bcc])].sort();
}

/**
 * The addresses to flag "new": the ones Gmail's sent mail (the row's own account, through the
 * gateway's client) has never written to. When that cannot be told — no client, a failed search —
 * EVERY recipient is flagged, so an outage or a bot's write never reads as "nobody new".
 */
async function trustedNewRecipients(db, row, shown, { gmail }) {
  const all = allRecipients(shown);
  if (!all.length) return [];
  // Keyed on the approval hash: the snapshot AND the account (and the provider ids), so an answer
  // one account gave is never read back for a row whose account was changed.
  const key = approvalHash(row);
  if (newRecipientCache.has(key)) return newRecipientCache.get(key);
  const ref = sendCredRef(row.credRef);
  if (!ref) return all;
  const account = accountKey(ref);
  const failed = searchFailedAt.get(account);
  if (failed != null && hintClock() - failed < NEW_RECIPIENT_FAILURE_BACKOFF_MS) return all;
  const client = gmailClientFor(ref, gmail);
  const found = client ? await newRecipients(db, shown, { gmail: client }) : null;
  if (!found) {
    searchFailedAt.set(account, hintClock());
    if (searchFailedAt.size > NEW_RECIPIENT_CACHE_MAX) searchFailedAt.delete(searchFailedAt.keys().next().value);
    return all;
  }
  searchFailedAt.delete(account);
  newRecipientCache.set(key, found);
  if (newRecipientCache.size > NEW_RECIPIENT_CACHE_MAX) newRecipientCache.delete(newRecipientCache.keys().next().value);
  return found;
}

/** Bidi controls and zero-width characters: shown on the card as `[U+XXXX]`, never as themselves. */
const INVISIBLE_RE = /[\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;

/** `text` with each invisible or direction-changing character written out as `[U+XXXX]`. */
export function visibleText(text) {
  return String(text ?? "").replace(INVISIBLE_RE, (c) => "[U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + "]");
}

/**
 * One row as the card reads it (the list's shape, for a single row). Everything shown is derived
 * here from the row, not taken from a bot-writable hint:
 *   - `snapshot` is the CANONICAL snapshot, the exact addresses `approvalHash` covers and the send
 *     would use (a stored form that is not canonical is shown as what it parses to, and is not
 *     sendable);
 *   - `account` is the non-secret `{ server, role }` the send would use, part of the hashed object;
 *   - `failReason` is one of SEND_FAILED's fixed lines, never stored text;
 *   - `caution` is never empty: "outside" when the row is marked tainted, otherwise "bot" (a
 *     bot-written row could clear `tainted`, so its absence only softens the line, never removes it).
 */
async function cardItem(db, row, { gmail = null } = {}) {
  const canonical = canonicalSnapshot(row.snapshot || {});
  const ref = canonicalCredRef(row.credRef);
  // What the card DISPLAYS: the canonical snapshot with every bidi control and zero-width
  // character in the subject and body written out visibly (`[U+202E]`), so a right-to-left
  // override cannot disguise the text. The hash, the hint and the send use the real text.
  const shown = { ...canonical, subject: visibleText(canonical.subject), body: visibleText(canonical.body) };
  return {
    id: row.id,
    state: row.state,
    snapshot: shown,
    // Computed from the row this answer shows, never read from the `content_hash` column: the tap
    // must name exactly what the operator is looking at (see sendStaged).
    contentHash: approvalHash(row),
    placeholders: findPlaceholders(canonical),
    newRecipients: await trustedNewRecipients(db, row, canonical, { gmail }),
    sendable: sendableRow(row),
    failReason: shownFailReason(row.failReason),
    tainted: row.tainted,
    caution: row.tainted ? "outside" : "bot",
    account: ref ? { server: visibleText(ref.server), role: ref.role } : null,
    providerDraftId: row.providerDraftId,
  };
}

/**
 * One row, in the same shape the list returns — the standalone page's read
 * (GET /dashboard/perch-api/staged/:id). Nothing here reconciles `sending` rows: that is the
 * card list's job, and a single read must never put a live send back on screen. It does re-read a
 * `staged` row the same way the list does (an hour old, once an hour), so a draft sent or deleted
 * in Gmail settles there too. A row that does not exist is null (the route answers 404).
 */
export async function getStagedItem(db, id, { gmail = null, now = Date.now() } = {}) {
  const found = await getStaged(db, id);
  if (!found) return null;
  const row = await recheckDraft(db, found, { gmail, now });
  return await cardItem(db, row, { gmail });
}