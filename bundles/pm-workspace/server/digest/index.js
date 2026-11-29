/**
 * PM Workspace — digest orchestrator.
 *
 * runDigest(): OWNER copy only. Run all adapters, render, reserve today's
 * pm_digests row ('sending') BEFORE the send, email via SMTP when configured,
 * record the outcome ('sent' | 'failed' | 'unknown'), and optionally push a
 * short summary to ntfy.
 *
 * queueDigestRequest(): BOT copy. Writes one pm_send_requests row and nothing
 * else: no digest row, no content, no socket.
 *
 * processSendRequests(): OWNER copy. Picks up queued requests: one requested
 * before today's daily digest went out is folded into it; one after is an
 * extra digest, capped per day in the file ledger (send-ledger.js).
 *
 * The FILE ledger decides every send; a pm_digests row is a record a bot could
 * forge, so no row state can stop, start or repeat a send.
 *
 * preview(): same assembly/rendering with NO side effects (no DB row,
 * no email, no ntfy).
 */

import { boardsSections } from "./adapters/boards.js";
import { briefingSection } from "./adapters/briefing.js";
import { googleSections } from "./adapters/google.js";
import { mondayLocalSection } from "./adapters/monday-local.js";
import { boxSection } from "./adapters/box.js";
import { outlookSections } from "./adapters/outlook.js";
import { plannerSection } from "../planner.js";
import { renderDigest } from "./render.js";
import { send as sendMail, smtpConfigured, classifySendError, outcomeForCode } from "../mailer.js";
import { createTasksDbClient } from "../db.js";
import { defaultLedgerPath, readLedger, updateLedger, MAX_DAILY_ATTEMPTS, MAX_EXTRA_PER_DAY, MAX_FORCE_PER_DAY } from "../send-ledger.js";

const NTFY_TIMEOUT_MS = 10_000;

/** Local calendar date as YYYY-MM-DD. */
export function localDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Assemble sections from every adapter. Adapters degrade internally. */
export async function assembleDigest(db, config) {
  const sections = [];
  const push = (result) => {
    if (Array.isArray(result)) sections.push(...result);
    else if (result) sections.push(result);
  };

  // Each adapter is individually guarded; a hard throw in one must not
  // take down the whole digest.
  const guarded = async (fn, title) => {
    try {
      return await fn();
    } catch (err) {
      return { title, available: false, reason: `adapter error: ${err.message}` };
    }
  };

  // Briefing leads the digest — distilled follow-ups before raw feeds.
  push(await guarded(() => briefingSection(config, localDate()), "Briefing"));

  // boardsSections' Trackers section reads board_defs/tasks_items on
  // tasks.db (Track 0 Phase B converged crow.db's tracker_defs/tracker_items
  // in there) — open one client here and hand it in so trackersSection
  // doesn't have to manage its own lifecycle; absent tasks.db still degrades
  // (createTasksDbClient returns null, trackersSection reports unavailable).
  let tdb = null;
  try {
    tdb = createTasksDbClient(config);
    push(await guarded(() => boardsSections(db, config, tdb), "Boards"));
  } finally {
    try { tdb?.close?.(); } catch { /* ignore */ }
  }

  push(await guarded(() => mondayLocalSection(db), "Monday sync"));
  push(await guarded(() => googleSections(config), "Google"));
  push(await guarded(() => boxSection(config), "Box"));
  push(await guarded(() => outlookSections(config), "Outlook"));
  push(await guarded(() => plannerSection(db), "Planner"));

  return { date: localDate(), sections };
}

/** Render-only preview — no DB writes, no sends. */
export async function preview(db, config) {
  const digest = await assembleDigest(db, config);
  const rendered = renderDigest(digest, config);
  return { date: digest.date, sections: digest.sections, ...rendered };
}

async function notifyNtfy(config, summary, date) {
  if (!config.NTFY_TOPIC) return { sent: false, reason: "NTFY_TOPIC unset" };
  try {
    const base = (config.NTFY_URL || "https://ntfy.sh").replace(/\/+$/, "");
    const res = await fetch(`${base}/${config.NTFY_TOPIC}`, {
      method: "POST",
      headers: { Title: `PM Digest ${date}` },
      body: summary,
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
    return { sent: res.ok, reason: res.ok ? null : `HTTP ${res.status}` };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

/** How long the owner's own 'sending' reservation may stand before it reads as a send that died. */
export const STALE_SENDING_MS = 10 * 60_000;

/** Codes for which a failed daily send is retried (bounded by MAX_DAILY_ATTEMPTS). */
const RETRYABLE_CODES = new Set(["AUTH_FAILED", "TLS"]);

const realNow = () => new Date();

/** The default content: the owner's own digest, built from its own data. */
async function buildOwnerContent(db, config, date) {
  const digest = await assembleDigest(db, config);
  const rendered = renderDigest(digest, config);
  return {
    subject: `PM Workspace Digest — ${date}`,
    html: rendered.html,
    text: rendered.text,
    summary: rendered.summary,
    sourcesJson: JSON.stringify(
      digest.sections.map((s) => ({ title: s.title, available: s.available, reason: s.reason || null }))
    ),
  };
}

/**
 * Hand one message to the transport. Returns { status, code } with status 'sent' | 'failed' |
 * 'unknown' and a fixed code (null when sent). Never throws, never returns server text.
 */
async function sendOnce(content, config, sendFn) {
  try {
    await sendFn({ subject: content.subject, html: content.html, text: content.text }, config);
    return { status: "sent", code: null };
  } catch (err) {
    const code = classifySendError(err);
    return { status: outcomeForCode(code), code };
  }
}

const ledgerCode = (err) => (["LEDGER_UNREADABLE", "LEDGER_UNWRITABLE", "LEDGER_LOCKED"].includes(err?.code) ? err.code : "LEDGER_UNWRITABLE");

/** Today's ledger for a read-only decision, or null when it cannot be read. */
export function ledgerToday(ledgerPath, date) {
  try { return readLedger(ledgerPath, date); } catch { return null; }
}

export async function digestRow(db, date) {
  const { rows } = await db.execute({
    sql: "SELECT id, sent_at, send_status, send_attempts, send_code, reserved_at FROM pm_digests WHERE digest_date = ?",
    args: [date],
  });
  return rows[0] || null;
}

/** Whether the owner's failed daily send will be retried by a later pass (bounded). From the LEDGER. */
export function dailyWillRetry(ledger) {
  return Boolean(ledger) && !ledger.daily_final && ledger.daily_last === "failed"
    && RETRYABLE_CODES.has(ledger.daily_code) && ledger.daily_attempts < MAX_DAILY_ATTEMPTS;
}

/** Whether today's daily digest has gone out (or may have: 'unknown'). From the LEDGER. */
export function dailyHasGoneOut(ledger) {
  return Boolean(ledger) && (ledger.daily_last === "sent" || ledger.daily_last === "unknown");
}

export const LEDGER_SEED_UNKNOWN_LINE = "[pm-workspace] send ledger created; today's digest is recorded as unknown because a sent row was already there";

/**
 * Create the ledger file the first time (the folder is the gateway's; see send-ledger.js). It is
 * never finalised from a crow.db row: a row for today that shows `sent_at` (an older copy's send)
 * makes today 'unknown' — no resend, never 'sent'. Returns { code } only when the ledger cannot be used.
 */
export async function seedLedger(db, ledgerPath, date, nowMs = Date.now) {
  if (ledgerToday(ledgerPath, date)?.fileExisted) return {};
  const row = await digestRow(db, date);
  const alreadySent = Boolean(row) && row.sent_at != null;
  try {
    await updateLedger(ledgerPath, date, (l) => {
      if (l.fileExisted) return {};
      if (alreadySent) {
        l.daily_last = "unknown";
        l.daily_code = "SENT_BEFORE_LEDGER";
        console.log(LEDGER_SEED_UNKNOWN_LINE);
      }
      return { write: true };
    }, { nowMs });
    return {};
  } catch (err) {
    return { code: ledgerCode(err) };
  }
}

/** Write today's record row: insert, or take over whatever row a bot or an older copy left. */
async function recordRow(db, date, content, fields) {
  await db.execute({
    sql: `INSERT INTO pm_digests (digest_date, html, summary, sources_json, sent_at, sent_via, send_status, send_attempts, send_code, reserved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(digest_date) DO UPDATE SET html = excluded.html, summary = excluded.summary,
            sources_json = excluded.sources_json, sent_at = excluded.sent_at, sent_via = excluded.sent_via,
            send_status = excluded.send_status, send_attempts = excluded.send_attempts,
            send_code = excluded.send_code, reserved_at = excluded.reserved_at`,
    args: [date, content.html, content.summary, content.sourcesJson, fields.sent_at ?? null, fields.sent_via ?? null,
      fields.send_status, fields.send_attempts ?? 0, fields.send_code ?? null, fields.reserved_at ?? null],
  });
}

/**
 * Run the digest for today: assemble, render, reserve (in the ledger), send, record. OWNER copy
 * only (the caller decides; a bot's copy queues a request instead).
 * @param {object} opts
 *   force        an owner's explicit re-send, at most MAX_FORCE_PER_DAY a day
 *   now          clock (() => Date)
 *   sendFn       the mailer's send (test seam)
 *   ledgerPath   the file ledger (test seam)
 *   buildContent (db, config, date) => {subject, html, text, summary, sourcesJson}
 *   notify       ntfy push (test seam)
 */
export async function runDigest(db, config, opts = {}) {
  const {
    force = false, now = realNow, sendFn = sendMail, ledgerPath = defaultLedgerPath(),
    buildContent = buildOwnerContent, notify = notifyNtfy,
  } = opts;
  const at = now();
  const date = localDate(at);
  const nowIso = at.toISOString();
  const nowMs = () => now().getTime();

  // ── First use of the ledger (no file yet): never finalised from a crow.db row. A row for today
  // that already shows a send (an older copy sent it) records today as 'unknown': no resend.
  const seeded = await seedLedger(db, ledgerPath, date, nowMs);
  if (seeded.code) return { ok: false, skipped: true, date, code: seeded.code };

  // ── No SMTP (an ntfy-only install, or a copy that has no credentials): never an attempt, never
  // final, so it cannot consume the day for a later run that has SMTP. Recorded once a day.
  if (!smtpConfigured(config)) {
    let d;
    try {
      d = await updateLedger(ledgerPath, date, (l) => {
        if (l.idle_done && !force) return { skip: true };
        l.idle_done = true;
        return { write: true };
      }, { nowMs });
    } catch (err) {
      return { ok: false, skipped: true, date, code: ledgerCode(err) };
    }
    if (d.skip) return { ok: true, skipped: true, date, code: "NOT_CONFIGURED" };
    const content = await buildContent(db, config, date);
    const ntfy = await notify(config, content.summary, date);
    if (!dailyHasGoneOut(d.ledger)) {
      await recordRow(db, date, content, { send_status: "failed", send_code: "NOT_CONFIGURED", sent_via: ntfy.sent ? "ntfy" : null });
    }
    return { ok: true, date, summary: content.summary, emailed: false, ntfy: ntfy.sent, send_status: "failed", send_code: "NOT_CONFIGURED" };
  }

  // The content is built BEFORE the reservation, so a slow adapter never holds one open.
  const content = await buildContent(db, config, date);

  // ── The ledger decides (one locked read-modify-write) ──
  let d;
  try {
    d = await updateLedger(ledgerPath, date, (l) => {
      let interrupted = null;
      if (l.daily_last === "sending") {
        const age = at.getTime() - Date.parse(l.daily_reserved_at || "");
        if (Number.isFinite(age) && age < STALE_SENDING_MS) return { code: "IN_FLIGHT" };
        // The OWNER's own reservation outlived every send deadline: it died after the hand-off.
        interrupted = l.daily_reserved_at;
        l.daily_last = "unknown";
        l.daily_code = "INTERRUPTED";
        l.daily_final = true;
        if (!force) return { write: true, code: "INTERRUPTED", interrupted };
      }
      if (force) {
        if (l.forced >= MAX_FORCE_PER_DAY) return { write: interrupted !== null, code: "FORCE_CAP_REACHED", refused: true, interrupted };
        l.forced += 1;
      } else {
        if (l.daily_last === "unknown") return { code: "DAILY_DONE" };
        if (l.daily_final || l.daily_attempts >= MAX_DAILY_ATTEMPTS) return { code: "DAILY_DONE" };
        if (l.daily_last === "failed" && !RETRYABLE_CODES.has(l.daily_code)) return { code: "DAILY_DONE" };
        l.daily_attempts += 1;
      }
      l.daily_last = "sending";
      l.daily_code = null;
      l.daily_reserved_at = nowIso;
      return { write: true, send: true, interrupted };
    }, { nowMs });
  } catch (err) {
    return { ok: false, skipped: true, date, code: ledgerCode(err) };
  }

  if (d.interrupted) {
    await db.execute({
      sql: "UPDATE pm_digests SET send_status = 'unknown', send_code = 'INTERRUPTED' WHERE digest_date = ? AND reserved_at = ?",
      args: [date, d.interrupted],
    });
  }
  if (d.refused) return { ok: false, skipped: true, date, code: d.code };
  if (!d.send) return { ok: true, skipped: true, date, code: d.code };

  const attempts = d.ledger.daily_attempts + d.ledger.forced;
  await recordRow(db, date, content, { send_status: "sending", send_attempts: attempts, reserved_at: nowIso });

  const outcome = await sendOnce(content, config, sendFn);

  // Record the outcome in the ledger, only over this pass's own reservation. If this write fails
  // the ledger keeps 'sending' and the stale rule later reads it as 'unknown' (never a resend).
  try {
    await updateLedger(ledgerPath, date, (l) => {
      if (l.daily_last !== "sending" || l.daily_reserved_at !== nowIso) return {};
      l.daily_last = outcome.status;
      l.daily_code = outcome.code;
      if (outcome.status === "sent" || outcome.status === "unknown") l.daily_final = true;
      return { write: true };
    }, { nowMs });
  } catch { /* see above */ }

  let ntfy = { sent: false };
  if (outcome.status === "sent" || !dailyWillRetry({ ...d.ledger, daily_last: outcome.status, daily_code: outcome.code })) {
    ntfy = await notify(config, content.summary, date);
  }
  let sentVia = outcome.status === "sent" ? "smtp" : null;
  if (ntfy.sent) sentVia = sentVia ? `${sentVia}+ntfy` : "ntfy";

  await db.execute({
    sql: `UPDATE pm_digests SET sent_at = ?, sent_via = ?, send_status = ?, send_code = ?
          WHERE digest_date = ? AND reserved_at = ?`,
    args: [outcome.status === "sent" ? nowIso : null, sentVia, outcome.status, outcome.code, date, nowIso],
  });

  return {
    ok: true,
    date,
    summary: content.summary,
    emailed: outcome.status === "sent",
    ntfy: ntfy.sent,
    send_status: outcome.status,
    send_code: outcome.code,
  };
}

const REQUESTER_RE = /^[A-Za-z0-9._@:-]{1,64}$/;

/**
 * BOT copy: queue one digest request. Writes ONLY kind, time and the claimed requester id. No
 * digest row is reserved, no content is built, no connection is opened.
 */
export async function queueDigestRequest(db, { requester = null, now = realNow } = {}) {
  const claimed = typeof requester === "string" && REQUESTER_RE.test(requester) ? requester : null;
  const r = await db.execute({
    sql: "INSERT INTO pm_send_requests (kind, requested_at, requester_claimed, status) VALUES ('digest', ?, ?, 'pending')",
    args: [now().toISOString(), claimed],
  });
  return { ok: true, queued: true, request_id: Number(r.lastInsertRowid) };
}

/** Pending rows kept; older pending ones are marked 'dropped'. */
export const MAX_PENDING_REQUESTS = 20;
/** Requests older than this are deleted. */
export const REQUEST_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** Prune: delete rows older than the retention (or with a requested_at that is not a time), drop surplus pending. */
async function pruneRequests(db, at) {
  const cutoff = new Date(at.getTime() - REQUEST_RETENTION_MS).toISOString();
  await db.execute({
    sql: "DELETE FROM pm_send_requests WHERE requested_at < ? OR requested_at NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'",
    args: [cutoff],
  });
  await db.execute({
    sql: `UPDATE pm_send_requests SET status = 'dropped' WHERE status = 'pending' AND id NOT IN
            (SELECT id FROM pm_send_requests WHERE status = 'pending' ORDER BY id DESC LIMIT ?)`,
    args: [MAX_PENDING_REQUESTS],
  });
}

/**
 * OWNER copy: handle pending requests. Nothing in a request row reaches the message: the owner
 * builds the content and sends from SMTP_USER to DIGEST_TO.
 * @param {object} opts  now, sendFn, ledgerPath, buildContent (as runDigest), and
 *   dailyPending  true when today's daily digest is still due (scheduled today, not yet out):
 *                 requests then wait and are folded into it.
 */
export async function processSendRequests(db, config, opts = {}) {
  const { now = realNow, sendFn = sendMail, ledgerPath = defaultLedgerPath(), buildContent = buildOwnerContent, dailyPending = false } = opts;
  const at = now();
  const date = localDate(at);
  const nowIso = at.toISOString();
  const nowMs = () => now().getTime();

  await pruneRequests(db, at);
  const { rows: pending } = await db.execute({
    sql: "SELECT id, requested_at FROM pm_send_requests WHERE status = 'pending' ORDER BY id LIMIT ?",
    args: [MAX_PENDING_REQUESTS],
  });
  if (pending.length === 0) return { handled: 0 };
  if (dailyPending) return { handled: 0, waiting: pending.length };

  // The fold line is the OWNER's own record of when today's digest went out (the ledger).
  const ledger = ledgerToday(ledgerPath, date);
  const outAt = dailyHasGoneOut(ledger) ? Date.parse(ledger.daily_reserved_at || "") : NaN;

  // Requested before today's daily went out: that digest answered it.
  const folded = [];
  const extras = [];
  for (const p of pending) {
    const reqAt = Date.parse(p.requested_at || "");
    if (Number.isFinite(outAt) && Number.isFinite(reqAt) && reqAt <= outAt) folded.push(p.id);
    else extras.push(p.id);
  }
  for (const id of folded) {
    await db.execute({
      sql: "UPDATE pm_send_requests SET status = 'folded', digest_date = ?, handled_at = ? WHERE id = ? AND status = 'pending'",
      args: [date, nowIso, id],
    });
  }

  // Claim every extra with the guard: a row another pass (or process) took is not ours.
  const claimed = [];
  for (const id of extras) {
    const r = await db.execute({
      sql: "UPDATE pm_send_requests SET status = 'claimed', handled_at = ? WHERE id = ? AND status = 'pending'",
      args: [nowIso, id],
    });
    if (r.rowsAffected === 1) claimed.push(id);
  }
  if (claimed.length === 0) return { handled: folded.length, folded: folded.length, extra: 0 };

  const finish = async (status, code) => {
    for (const id of claimed) {
      await db.execute({
        sql: "UPDATE pm_send_requests SET status = ?, result_code = ?, digest_date = ?, handled_at = ? WHERE id = ? AND status IN ('claimed', 'sending')",
        args: [status, code, date, nowIso, id],
      });
    }
    return { handled: folded.length + claimed.length, folded: folded.length, extra: claimed.length, status, code };
  };

  // No SMTP (an ntfy-only install): the request fails; the daily row and the cap are untouched.
  if (!smtpConfigured(config)) return finish("failed", "NOT_CONFIGURED");

  // Build first: a build that throws hands the claimed rows back, and costs no cap.
  let content;
  try {
    content = await buildContent(db, config, date);
  } catch {
    for (const id of claimed) {
      await db.execute({ sql: "UPDATE pm_send_requests SET status = 'pending', handled_at = NULL WHERE id = ? AND status = 'claimed'", args: [id] });
    }
    return { handled: folded.length, folded: folded.length, extra: 0, code: "BUILD_FAILED" };
  }

  // Every request claimed in this pass is answered by ONE extra digest, counted once in the file,
  // BEFORE the hand-off.
  let d;
  try {
    d = await updateLedger(ledgerPath, date, (l) => {
      if (l.extras >= MAX_EXTRA_PER_DAY) return { capped: true };
      l.extras += 1;
      return { write: true };
    }, { nowMs });
  } catch (err) {
    return finish("failed", ledgerCode(err));
  }
  if (d.capped) return finish("capped", "CAP_REACHED");
  for (const id of claimed) {
    await db.execute({ sql: "UPDATE pm_send_requests SET status = 'sending' WHERE id = ? AND status = 'claimed'", args: [id] });
  }
  const outcome = await sendOnce(content, config, sendFn);
  return finish(outcome.status, outcome.code);
}
