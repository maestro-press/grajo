// Simulate a claim by a host that then died (S26 round 2): the host-side generations file, not the
// row, records a sealed job's claims, so a test that wants "a job left running by a dead worker"
// must claim it THROUGH the file (`attempts` times, as many crashed runs) and then set the row the
// way the dead worker left it. A row merely UPDATEd to 'running' is no claim the file made, and
// recovery refuses it.
import Database from "better-sqlite3";
import { claimBotJob, recoverBotJobClaim } from "../../servers/shared/bot-job-seal.js";

/** A pid above the kernel's pid_max: never alive. */
export const DEAD_PID = 999999999;

export function simulateDeadClaim(dbPath, jobId, { attempts = 1, pid = DEAD_PID } = {}) {
  const c = new Database(dbPath);
  try {
    const read = () => c.prepare("SELECT * FROM bot_jobs WHERE job_id = ?").get(jobId);
    for (let i = 0; i < attempts; i++) {
      const r = claimBotJob(read(), { pid });
      if (!r.ok) throw new Error(`simulateDeadClaim: claim ${i + 1} refused (${r.reason})`);
      if (i < attempts - 1) {
        const back = recoverBotJobClaim(read(), { alive: () => false, maxAttempts: Number.MAX_SAFE_INTEGER });
        if (back.action !== "requeued") throw new Error(`simulateDeadClaim: re-queue ${i + 1} failed (${back.action})`);
      }
    }
    c.prepare("UPDATE bot_jobs SET status='running', worker_pid=?, attempts=?, started_at=datetime('now') WHERE job_id=?").run(pid, attempts, jobId);
  } finally { c.close(); }
}
