/**
 * Pre-listen boot for the `bot:job` family (S26): seal the bot_jobs rows that predate sealing,
 * cancel the ones that must not be trusted, and record the era.
 *
 * ORDER. `servers/gateway/index.js` runs this right after the `bot:def` boot (which loads or creates
 * the token-mac key), before listen — so the gateway's own job drain (started after listen) never
 * sees a row the converter has not visited.
 *
 * WHAT THE FIRST RUN DOES, in ONE immediate write transaction:
 *   - every FINISHED row (any status but queued/running) is sealed as HISTORY: its MAC verifies, its
 *     generation is never live, so it can never be claimed (a finished job a bot re-queues is refused);
 *   - every queued or running row whose principal is NOT the owner's is re-sealed LIVE, for its own
 *     bot exactly as it stands (a cron job, a delegation, a card job dispatched without the owner's
 *     session) — the job keeps running or runs as it would have;
 *   - every queued or running row whose principal IS the owner's is CANCELLED (status 'cancelled', a
 *     fixed error) and never sealed: a contained bot could have planted it before this release, and
 *     nothing about the row can tell. The owner gets ONE bell listing each (bot name, job id, created
 *     time — never the goal) and re-queues anything real from the board;
 *   - the generations file is seeded (one write) and the host era record is set to "converted" — as
 *     the LAST step INSIDE the transaction.
 * Then, after the commit, the token-mac family marker and its DB mirror (`token_hmac_era:bot:job`)
 * are written, and the bell rings.
 *
 * WHY NO CLAIM CAN RUN BETWEEN THE READS AND THE ERA WRITE. Every claim (job_runner.claimNextJob) is
 * itself a `BEGIN IMMEDIATE` transaction that reads and claims in one go, and this conversion holds
 * SQLite's write lock (`db.runTransaction` → better-sqlite3 `.immediate()`) from its first read
 * through its era write. A claimer in another process (the bridge tick, the gateways host) that
 * arrives meanwhile waits on busy_timeout and then runs AFTER the commit, when the era record already
 * says "converted". And before the record exists, a claimer HOLDS every unsealed row (never runs it,
 * never refuses it — servers/shared/bot-job-seal.js `verifyBotJob`'s `hold`), so not even a claim
 * that started before this boot can run a planted row.
 *
 * IDEMPOTENT. Once the record says "converted" the boot only prunes the generations file (live
 * entries whose job is finished, or orphaned plans older than an hour) and reports how many unsealed
 * queued rows there are (they are refused at claim). It never seals a row again: a row that appears
 * unsealed after the era was not written by a key holder.
 *
 * NEVER TAKES THE GATEWAY DOWN. A key problem or a failed transaction records "failed" (unless the
 * era is already converted), logs one line and returns; unsealed rows stay HELD until a boot succeeds.
 */
import {
  BOT_JOB_FAMILY, BOT_JOB_LIVE_STATUSES, JOB_ID_RE, botJobRowTypesOk, macBotJob, pruneBotJobLive,
  readBotJobEraState, seedBotJobGenerations, writeBotJobEraState,
} from "../../shared/bot-job-seal.js";
import { ensureSigningKeyFor } from "../../shared/bot-def-mac.js";
import { markConverted } from "../../shared/token-mac.js";
import { BOT_JOBS_DDL, missingBotJobsColumns } from "../../../scripts/pi-bots/bot-jobs-schema.mjs";
import { createNotification } from "../../shared/notifications.js";
import { fill, t } from "../dashboard/shared/i18n.js";
import { writeSetting } from "../dashboard/settings/registry.js";

/** The fixed error a cancelled legacy owner job carries. */
export const LEGACY_OWNER_JOB_CANCELLED =
  "cancelled: queued as your own turn before Crow sealed bot jobs; re-queue it from the board if it is real";
/** The bell's source (and its dedupe anchor in the notifications table). */
export const CANCEL_BELL_SOURCE = "bot-jobs";
const BELL_LIST_CAP = 20;

function recordEra(state, reason) {
  try {
    writeBotJobEraState(state, { reason });
  } catch (err) {
    console.error(`[bot-job] the era record could not be written (${err?.code || err?.message || err}); unsealed jobs stay HELD.`);
  }
}

async function ensureColumns(db) {
  const info = await db.execute("PRAGMA table_info(bot_jobs)");
  const names = (info.rows || []).map((r) => r.name);
  if (names.length) {
    for (const stmt of missingBotJobsColumns(names)) await db.execute(stmt);
  }
  await db.executeMultiple(BOT_JOBS_DDL);
}

async function readLanguage(db) {
  try {
    const { rows } = await db.execute({ sql: "SELECT value FROM dashboard_settings WHERE key = 'language'", args: [] });
    return rows?.[0]?.value === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

/** Owner-visible text only from safe shapes: the rows are bot-writable. */
const CTRL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;
function displayText(v, max = 80) {
  const s = String(v ?? "").replace(CTRL, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
const safeId = (v) => (typeof v === "string" && JOB_ID_RE.test(v) ? v : "(unprintable id)");
const safeTime = (v) => (typeof v === "string" && /^[0-9TZ:. -]{1,32}$/.test(v) ? v : "?");

async function ringCancelBell(db, cancelled, { notify, lang }) {
  const language = lang || (await readLanguage(db));
  const names = new Map();
  for (const job of cancelled) {
    if (names.has(job.bot_id)) continue;
    let name = null;
    try {
      const { rows } = await db.execute({ sql: "SELECT display_name FROM pi_bot_defs WHERE bot_id = ?", args: [String(job.bot_id)] });
      name = rows?.[0]?.display_name ? displayText(rows[0].display_name) : null;
    } catch { name = null; }
    if (!name) name = typeof job.bot_id === "string" && /^[A-Za-z0-9._@:-]{1,64}$/.test(job.bot_id) ? job.bot_id : "?";
    names.set(job.bot_id, name);
  }
  const items = cancelled.slice(0, BELL_LIST_CAP).map((job) => fill(t("notif.botJobsCancelled.item", language), {
    bot: names.get(job.bot_id), job: safeId(job.job_id), created: safeTime(job.created_at),
  }));
  if (cancelled.length > BELL_LIST_CAP) items.push(fill(t("notif.botJobsCancelled.more", language), { n: cancelled.length - BELL_LIST_CAP }));
  await notify(db, {
    title: t("notif.botJobsCancelled.title", language),
    body: `${t("notif.botJobsCancelled.body", language)}\n${items.map((i) => `• ${i}`).join("\n")}`,
    type: "attention",
    source: CANCEL_BELL_SOURCE,
    priority: "high",
    action_url: "/dashboard/board",
    metadata: { kind: "bot-jobs-cancelled", count: cancelled.length, job_ids: cancelled.slice(0, BELL_LIST_CAP).map((j) => safeId(j.job_id)) },
  });
}

/**
 * Run the boot.
 *
 * @param {{db: object, notify?: Function, lang?: string, runTransaction?: (work: Function) => any}} o
 *   `db` is the gateway's crow.db client. `notify` (createNotification-shaped) and `runTransaction`
 *   are test seams; production passes neither.
 * @returns {Promise<{state: string, sealed?: number, resealed?: number, cancelled?: number, reason?: string}>}
 *   Never throws for an expected failure.
 */
export async function runBotJobMacBoot({ db, notify = createNotification, lang = null, runTransaction } = {}) {
  if (!db) throw new TypeError("runBotJobMacBoot needs a crow.db client");
  const inTransaction = typeof runTransaction === "function" ? runTransaction : (work) => db.runTransaction(work);

  try {
    await ensureColumns(db);
  } catch (err) {
    console.error(`[bot-job] could not add the seal columns (${err?.message || err}); unsealed jobs stay HELD.`);
    if (readBotJobEraState().state !== "converted") recordEra("failed", "columns");
    return { state: "failed", reason: "columns" };
  }

  // ─── already converted: maintenance only ───
  if (readBotJobEraState().state === "converted") {
    try {
      const { rows } = await db.execute({ sql: "SELECT job_id, status, job_mac FROM bot_jobs", args: [] });
      const status = new Map((rows || []).map((r) => [String(r.job_id), String(r.status)]));
      const dropped = pruneBotJobLive((id) => (status.has(id) ? status.get(id) : null));
      if (dropped.length) console.log(`[bot-job] pruned ${dropped.length} spent job generation(s) (or marked orphaned plans spent)`);
      const unsealed = (rows || []).filter((r) => r.status === "queued" && (r.job_mac == null || r.job_mac === "")).length;
      if (unsealed) console.warn(`[bot-job] ${unsealed} queued job(s) carry no seal on a converted instance; they are refused at claim`);
    } catch (err) {
      console.warn(`[bot-job] the generations maintenance failed (${err?.message || err}); left as it was.`);
    }
    return { state: "converted", scan: true };
  }

  try {
    ensureSigningKeyFor();
  } catch (err) {
    console.error(`[bot-job] no usable token-mac key (${err?.state || err?.message || err}); bot jobs stay HELD until it is fixed.`);
    recordEra("failed", "key");
    return { state: "failed", reason: "key" };
  }

  // ─── the conversion: ONE immediate transaction, the era record written last inside it ───
  let result;
  try {
    result = await inTransaction((run) => {
      const rows = run({ sql: "SELECT * FROM bot_jobs ORDER BY created_at, rowid", args: [] }).rows || [];
      const toSeal = [];
      const cancelled = [];
      const unsealable = [];
      for (const row of rows) {
        const live = BOT_JOB_LIVE_STATUSES.includes(row.status);
        if (live && row.principal === "owner") {
          // A bot could have planted it: never sealed, cancelled, listed for the owner.
          cancelled.push({ job_id: row.job_id, bot_id: row.bot_id, created_at: row.created_at });
          continue;
        }
        if (row.job_mac != null && row.job_mac !== "") {
          // Sealed by a writer of this release already (a runner wrote it before the gateway booted):
          // nothing to do. A sealed row that does not verify is left as it is, and is refused at claim.
          continue;
        }
        if (!botJobRowTypesOk({ ...row, job_generation: 1 })) {
          unsealable.push(row);
          continue;
        }
        toSeal.push({ row, live });
      }
      // A queued row's entry is `queued`; a running row's is `claimed` by its worker (an old-code
      // runner restarted at deploy is dead, and host recovery then re-queues it once, by the file);
      // a finished row gets no entry at all (history: never claimable).
      const gens = seedBotJobGenerations(toSeal.map(({ row, live }) => ({
        jobId: row.job_id,
        live,
        pid: live && row.status === "running" && Number.isSafeInteger(row.worker_pid) ? row.worker_pid : undefined,
        attempt: Number.isSafeInteger(row.attempts) ? row.attempts : 0,
      })));
      for (const { row } of toSeal) {
        const g = gens.get(String(row.job_id));
        const job_mac = macBotJob({ ...row, job_generation: g });
        run({ sql: "UPDATE bot_jobs SET job_mac = ?, job_generation = ? WHERE job_id = ? AND job_mac IS NULL", args: [job_mac, g, row.job_id] });
      }
      for (const job of cancelled) {
        run({
          sql: "UPDATE bot_jobs SET status = 'cancelled', error = ?, ended_at = datetime('now') WHERE job_id = ? AND status IN ('queued', 'running')",
          args: [LEGACY_OWNER_JOB_CANCELLED, job.job_id],
        });
      }
      // A live row this release cannot seal (stored types the writer never stores) is cancelled too:
      // it could never verify, and leaving it queued would only have it refused at the next claim.
      for (const row of unsealable) {
        if (!BOT_JOB_LIVE_STATUSES.includes(row.status)) continue;
        run({
          sql: "UPDATE bot_jobs SET status = 'cancelled', error = ?, ended_at = datetime('now') WHERE job_id = ? AND status IN ('queued', 'running')",
          args: ["cancelled: this job's stored fields could not be sealed", row.job_id],
        });
      }
      // LAST, still under the write lock: from here every claim sees the converted era.
      writeBotJobEraState("converted");
      return {
        sealed: toSeal.filter((x) => !x.live).length,
        resealed: toSeal.filter((x) => x.live).length,
        cancelled,
        unsealable: unsealable.length,
      };
    });
  } catch (err) {
    console.error(`[bot-job] the conversion failed (${err?.message || err}); unsealed jobs stay HELD and the next boot retries.`);
    if (readBotJobEraState().state !== "converted") recordEra("failed", "conversion-failed");
    return { state: "failed", reason: String(err?.message || err) };
  }

  await markConverted(BOT_JOB_FAMILY, {
    count: result.sealed + result.resealed,
    writeSetting: (k, v, o) => writeSetting(db, k, v, o),
  }).catch((err) => {
    // The host record already decides the era; the marker and the mirror are evidence only.
    console.warn(`[bot-job] the token-mac family marker could not be written (${err?.message || err}).`);
  });

  console.log(
    `[bot-job] converted: ${result.sealed} finished job(s) sealed as history, ${result.resealed} queued/running job(s) re-sealed, `
    + `${result.cancelled.length} owner job(s) cancelled`
    + (result.unsealable ? `, ${result.unsealable} job(s) left unsealed (unexpected stored types)` : ""),
  );
  if (result.cancelled.length) {
    try {
      await ringCancelBell(db, result.cancelled, { notify, lang });
    } catch (err) {
      console.warn(`[bot-job] the cancelled-jobs bell could not be sent (${err?.message || err}).`);
    }
  }
  return { state: "converted", sealed: result.sealed, resealed: result.resealed, cancelled: result.cancelled.length };
}

