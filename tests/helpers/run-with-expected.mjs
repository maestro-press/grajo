/**
 * Tests' way to execute a run: `executeRun` REQUIRES the caller's own record of who asked for the run
 * (production's scheduler hook always knows it), so a test that started a run hands the run's own
 * trigger and requester back, read from the row it just wrote. A test about a row rewritten before the
 * claim calls `executeRun` directly with the values it means.
 */
import { executeRun } from "../../servers/gateway/reports/run.js";

export async function runWithExpected(db, deps, runId) {
  const { rows } = await db.execute({
    sql: `SELECT "trigger", requested_by FROM report_runs WHERE id = ?`,
    args: [runId],
  });
  const row = rows[0];
  // A run that does not exist still gets a well-formed identity, so the engine's own "no such run"
  // answer is what the test sees.
  const expected = row
    ? { trigger: String(row.trigger), requestedBy: String(row.requested_by) }
    : { trigger: "manual", requestedBy: "owner" };
  return executeRun(db, deps, runId, expected);
}
