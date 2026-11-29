/**
 * PM Workspace — SMTP mailer for the daily digest.
 *
 * Transport from SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS. The From
 * address is SMTP_USER; recipient is DIGEST_TO.
 *
 * TLS is fixed here the way Crow Mail fixes it (servers/gateway/mail/adapter/imap-smtp.js
 * smtpTransportOptions; COPIED, because an installed copy of this bundle cannot import gateway
 * code): 465 is TLS from the first byte, 587 must upgrade with STARTTLS or the send fails, every
 * other port is refused before any connection, the certificate is always checked, every phase is
 * bounded, and nothing is logged. tests/pm-workspace-mail.test.js pins every option.
 *
 * A failure is reported as a fixed code only (classifySendError), never the server's reply.
 */

import nodemailer from "nodemailer";

/** Crow Mail's phase budgets (imap-smtp.js DEFAULT_TIMEOUTS connectMs/greetingMs/socketMs). */
export const SMTP_TIMEOUTS = Object.freeze({
  connectionTimeout: 15_000,
  greetingTimeout: 15_000,
  socketTimeout: 60_000,
});

/**
 * The whole exchange's budget (Crow Mail's sendMs). Under the digest's 10-minute stale rule, so
 * a reservation is never read as interrupted while its send is still running.
 */
export const SEND_DEADLINE_MS = 300_000;

/** The fixed codes a send can end with. */
export const SEND_CODES = Object.freeze([
  "NOT_CONFIGURED", // nothing to send with (no connection made)
  "PORT_REFUSED", // SMTP_PORT is not 465 or 587 (no connection made)
  "AUTH_FAILED",
  "TLS",
  "TIMEOUT",
  "NETWORK",
  "PROTOCOL",
]);

/**
 * The codes whose outcome is UNKNOWN once the message was handed to the transport: the server
 * may have accepted it, so it is never sent again. AUTH_FAILED and TLS end before any message is
 * accepted, and the two config codes before any connection, so those are plain failures.
 */
const UNKNOWN_OUTCOME = new Set(["TIMEOUT", "NETWORK", "PROTOCOL"]);

export class SmtpSendError extends Error {
  constructor(code) {
    super(code);
    this.name = "SmtpSendError";
    this.code = code;
  }
}

/** "unknown" (never resent) or "failed" (a bounded retry may follow) for a send code. */
export function outcomeForCode(code) {
  return UNKNOWN_OUTCOME.has(code) ? "unknown" : "failed";
}

const TLS_CODE_RE = /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED)/;
const TIMEOUT_CODES = new Set(["ETIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT", "Timeout"]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ENOTFOUND", "ECONNRESET", "EPIPE", "ECONNABORTED",
  "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "EHOSTDOWN", "EAI_AGAIN",
  "ESOCKET", "ECONNECTION", "EPROTO",
]);

/**
 * A nodemailer error as one fixed code (the same mapping as Crow Mail's toMailError). Reads only
 * `code`, `responseCode` and `name`; never `message`, `response` or `command`. Anything not
 * recognised is PROTOCOL (an unknown outcome).
 */
export function classifySendError(err) {
  if (err instanceof SmtpSendError) return err.code;
  const code = typeof err?.code === "string" ? err.code : "";
  const name = typeof err?.name === "string" ? err.name : "";
  if (code === "EAUTH" || err?.responseCode === 535) return "AUTH_FAILED";
  if (code === "ETLS" || TLS_CODE_RE.test(code)) return "TLS";
  if (TIMEOUT_CODES.has(code) || name === "TimeoutError") return "TIMEOUT";
  if (NETWORK_CODES.has(code)) return "NETWORK";
  return "PROTOCOL";
}

export function smtpConfigured(config) {
  return Boolean(config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASS && config.DIGEST_TO);
}

/** The nodemailer options for this config. Throws SmtpSendError("PORT_REFUSED") for any port but 465/587. */
export function smtpTransportOptions(config) {
  const port = Number(config.SMTP_PORT || 587);
  if (port !== 465 && port !== 587) throw new SmtpSendError("PORT_REFUSED");
  const options = {
    host: config.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
    logger: false,
    debug: false,
    disableFileAccess: true,
    disableUrlAccess: true,
    pool: false,
    ...SMTP_TIMEOUTS,
    tls: { rejectUnauthorized: true },
  };
  if (port === 587) options.requireTLS = true;
  return options;
}

export function createTransport(config, { createTransportFn = nodemailer.createTransport } = {}) {
  return createTransportFn(smtpTransportOptions(config));
}

/**
 * Send an email from SMTP_USER to DIGEST_TO. Throws SmtpSendError with a fixed code on failure.
 * @param {{subject:string, html:string, text?:string}} msg
 * @param {object} config loadConfig() result
 * @param {{createTransportFn?: Function, deadlineMs?: number}} [opts] test seams: the transport
 *   factory and the overall deadline (default SEND_DEADLINE_MS; past it the send is TIMEOUT)
 */
export async function send({ subject, html, text }, config, opts = {}) {
  if (!smtpConfigured(config)) throw new SmtpSendError("NOT_CONFIGURED");
  const transport = createTransport(config, opts);
  const deadlineMs = Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0 ? opts.deadlineMs : SEND_DEADLINE_MS;
  let timer;
  try {
    const info = await Promise.race([
      transport.sendMail({
        from: config.SMTP_USER,
        to: config.DIGEST_TO,
        subject,
        html,
        text: text || undefined,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new SmtpSendError("TIMEOUT")), deadlineMs);
      }),
    ]);
    return { messageId: info?.messageId, accepted: info?.accepted };
  } catch (err) {
    throw new SmtpSendError(classifySendError(err));
  } finally {
    clearTimeout(timer);
    try { transport.close?.(); } catch { /* ignore */ }
  }
}
