/**
 * PM Workspace — in-process schedulers.
 *
 * Only started in the OWNER copy (CROW_ADDON_HOST=gateway, owner-mode.js)
 * AND when PM_RUN_CRON=1 (enable it on exactly one server registration per
 * host, or two gateways sharing a DB will double-send). A bot's copy never
 * starts them, whatever its env says: it would fall back to the default
 * DIGEST_CRON and reserve or send a digest it cannot finish.
 *
 * A single 60s setInterval drives the jobs:
 *   - Mail (send-pass.js): once the most recent $DIGEST_CRON occurrence for
 *     TODAY has passed, today's digest is reserved and sent (startup
 *     catch-up included; a final 'sent'/'unknown' row is never resent), then
 *     queued bot requests are folded into it or sent as capped extras.
 *   - Sync: fires when the most recent $SYNC_CRON occurrence is newer
 *     than the last run (in-memory, seeded from pm_sync_log on start).
 */

import { mailPass, mailLockBusy, prevOccurrence } from "./send-pass.js";
import { isOwnerMode } from "../owner-mode.js";
import { runSync } from "../sync/monday.js";
import { exportApproved, reconcile, plannerConfigured } from "../planner.js";

const TICK_MS = 60_000;

export function startCrons(db, loadConfig, { env = process.env } = {}) {
  if (!isOwnerMode(env)) {
    console.log("[pm-workspace] crons not started (not the gateway-supervised copy)");
    return null;
  }
  const state = {
    lastSyncRun: null, // Date
    lastPlannerRun: null, // Date
    digestRunning: false,
    syncRunning: false,
    plannerRunning: false,
    timer: null,
  };

  // Seed lastSyncRun from pm_sync_log so a restart doesn't immediately re-fire.
  db.execute({
    sql: "SELECT MAX(run_at) AS last FROM pm_sync_log WHERE action = 'run_start'",
    args: [],
  })
    .then(({ rows }) => {
      if (rows[0]?.last) state.lastSyncRun = new Date(rows[0].last.replace(" ", "T") + "Z");
    })
    .catch(() => {});

  async function tick() {
    const config = loadConfig();
    const now = new Date();

    // ── Digest + queued requests (one lock; fixed codes only in the log) ──
    if (!state.digestRunning && !mailLockBusy()) {
      state.digestRunning = true;
      try {
        const { daily, requests } = await mailPass(db, config);
        if (daily && !daily.skipped) {
          console.log(`[pm-workspace cron] digest ${daily.date}: ${daily.send_status}${daily.send_code ? ` (${daily.send_code})` : ""}`);
        } else if (daily && daily.code && daily.code !== "DAILY_DONE" && daily.code !== "IN_FLIGHT") {
          console.log(`[pm-workspace cron] digest skipped (${daily.code})`);
        }
        if (requests && requests.extra) {
          console.log(`[pm-workspace cron] requested digest: ${requests.status}${requests.code ? ` (${requests.code})` : ""}`);
        }
      } catch (err) {
        console.error(`[pm-workspace cron] digest pass failed (${err?.code && /^[A-Z_]{1,40}$/.test(err.code) ? err.code : "ERROR"})`);
      } finally {
        state.digestRunning = false;
      }
    }

    // ── Sync ──
    if (!state.syncRunning) {
      const prev = prevOccurrence(config.SYNC_CRON, now);
      if (prev && (!state.lastSyncRun || prev > state.lastSyncRun)) {
        state.syncRunning = true;
        state.lastSyncRun = now;
        try {
          const result = await runSync(db, config);
          if (!result.skipped) {
            console.log(`[pm-workspace cron] sync: ${JSON.stringify(result.totals || result)}`);
          }
        } catch (err) {
          console.error(`[pm-workspace cron] sync failed: ${err.message}`);
        } finally {
          state.syncRunning = false;
        }
      }
    }
    // ── Planner (export approved → feed file, reconcile confirmations) ──
    if (!state.plannerRunning && plannerConfigured(config)) {
      const prev = prevOccurrence(config.PLANNER_CRON, now);
      if (prev && (!state.lastPlannerRun || prev > state.lastPlannerRun)) {
        state.plannerRunning = true;
        state.lastPlannerRun = now;
        try {
          const exported = await exportApproved(db, config);
          if (exported.exported > 0) {
            console.log(`[pm-workspace cron] planner exported ${exported.exported} → ${exported.file}`);
          }
          const rec = await reconcile(db, config);
          if (rec.confirmed > 0) {
            console.log(`[pm-workspace cron] planner confirmed ${rec.confirmed} event(s)`);
          }
        } catch (err) {
          console.error(`[pm-workspace cron] planner failed: ${err.message}`);
        } finally {
          state.plannerRunning = false;
        }
      }
    }
  }

  state.timer = setInterval(() => {
    tick().catch((err) => console.error(`[pm-workspace cron] tick error: ${err.message}`));
  }, TICK_MS);
  if (typeof state.timer.unref === "function") state.timer.unref();

  // First tick shortly after boot for startup catch-up.
  setTimeout(() => {
    tick().catch((err) => console.error(`[pm-workspace cron] first tick error: ${err.message}`));
  }, 5_000).unref?.();

  console.log("[pm-workspace] crons started (PM_RUN_CRON=1, gateway-supervised copy)");
  return state;
}
