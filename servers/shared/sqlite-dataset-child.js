/**
 * Child process for the off-process dataset helpers in
 * servers/shared/sqlite-datasets.js: runs one read-only query (or schema
 * read) with every check of the synchronous path (path rules, read-only
 * connection, one statement, row and byte caps) and sends the result back
 * over IPC. A separate process, not a worker thread, because a single long
 * SQLite step never returns to JavaScript and a thread cannot be stopped
 * mid-step; the parent SIGKILLs this process at its wall-clock limit.
 * On Linux the parent starts this process under a data-segment limit
 * (prlimit), so one huge value fails here (possibly aborting this process)
 * instead of growing it.
 *
 * A `denyPragma` job makes `runReadOnlyQuery` load `node:sqlite` (the one engine
 * with an authorizer) to refuse a statement that uses a PRAGMA; the parent also
 * starts this process with `--disable-warning=ExperimentalWarning` so that
 * import's ExperimentalWarning never reaches a log. Nothing else is silenced.
 *
 * Every job also carries the caller's path rules (`projectId`, `sharedAllowed`) and, when the caller
 * checked the file first, its device+inode pin (`expect`) — this process re-applies the same checks
 * to the path it is about to open, so a parent decision is never merely trusted here.
 */
import { runReadOnlyQuery, readDatasetSchema } from "./sqlite-datasets.js";

process.once("message", (job) => {
  let reply;
  // The job carries the caller's path rules (`projectId`, `sharedAllowed`) and the device+inode pin,
  // so this process re-checks the path it is about to open rather than trusting the parent.
  const pathOpts = { projectId: job && job.projectId, sharedAllowed: job && job.sharedAllowed === true };
  try {
    const result = job && job.op === "schema"
      ? readDatasetSchema(job.path, { ...pathOpts, expect: job.expect })
      : runReadOnlyQuery(job.path, job.sql, {
        maxRows: job.maxRows,
        maxBytes: job.maxBytes,
        expect: job.expect,
        denyPragma: job.denyPragma,
        ...pathOpts,
      });
    reply = { ok: true, result };
  } catch (err) {
    reply = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  process.send(reply, () => process.exit(0));
});
