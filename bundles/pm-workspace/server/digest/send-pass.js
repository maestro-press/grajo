/**
 * PM Workspace — the owner's mail pass: today's daily digest, then queued requests, under ONE
 * in-process lock (the cron tick and the owner's own crow_pm_digest_send share it), so a
 * request and the daily digest are never sent side by side.
 *
 * A request made while today's daily digest is still due waits and is folded into it; one made
 * after it went out is an extra digest, counted against the file cap (send-ledger.js). On a day
 * the schedule has no digest, a request is an extra straight away.
 */
import parser from "cron-parser";
import { runDigest, processSendRequests, localDate, ledgerToday, dailyHasGoneOut, dailyWillRetry } from "./index.js";
import { defaultLedgerPath } from "../send-ledger.js";

/**
 * Parse with whichever cron-parser is installed: the bundle pins 4.x (`parseExpression`); the
 * repo root carries 5.x (`CronExpressionParser.parse`), which is what an in-repo run resolves.
 */
function parseCron(expr, currentDate) {
  if (typeof parser?.parseExpression === "function") return parser.parseExpression(expr, { currentDate });
  return parser.CronExpressionParser.parse(expr, { currentDate });
}

/** Most recent occurrence of a cron expression at/before `now`, or null on a bad expression. */
export function prevOccurrence(expr, now = new Date()) {
  try {
    return parseCron(expr, now).prev().toDate();
  } catch (err) {
    console.warn(`[pm-workspace cron] bad cron expression "${expr}": ${err.message}`);
    return null;
  }
}

/** True once today's occurrence of the digest schedule has passed. */
export function dailyDue(expr, now = new Date()) {
  const prev = prevOccurrence(expr, now);
  return Boolean(prev) && localDate(prev) === localDate(now);
}

/** True when the digest schedule has an occurrence anywhere in today (local). */
export function dailyScheduledToday(expr, now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  try {
    const next = parseCron(expr, new Date(midnight.getTime() - 1)).next().toDate();
    return localDate(next) === localDate(now);
  } catch {
    return false;
  }
}

let chain = Promise.resolve();
let busy = 0;

/** Run `fn` under the mail lock (serialized). */
export function withMailLock(fn) {
  busy += 1;
  const run = chain.then(() => fn());
  chain = run.catch(() => {}).finally(() => { busy -= 1; });
  return run;
}

/** Whether a mail pass (or an owner send) holds or waits for the lock. */
export function mailLockBusy() {
  return busy > 0;
}

/**
 * One pass, under the lock. `opts` is handed to runDigest / processSendRequests (now, sendFn,
 * ledgerPath, buildContent, notify). Returns { daily, requests } with fixed codes only.
 */
export function mailPass(db, config, opts = {}) {
  return withMailLock(async () => {
    const now = opts.now || (() => new Date());
    const at = now();
    const due = dailyDue(config.DIGEST_CRON, at);
    const daily = due ? await runDigest(db, config, opts) : null;

    let dailyPending = false;
    if (dailyScheduledToday(config.DIGEST_CRON, at)) {
      if (!due) dailyPending = true;
      else {
        // The owner's own ledger, never a crow.db row, says whether the daily is still on its way.
        const ledger = ledgerToday(opts.ledgerPath || defaultLedgerPath(), localDate(at));
        dailyPending = Boolean(ledger) && !dailyHasGoneOut(ledger) && (ledger.daily_last === "sending" || dailyWillRetry(ledger));
      }
    }
    const requests = await processSendRequests(db, config, { ...opts, dailyPending });
    return { daily, requests };
  });
}
