/**
 * The gateway's way into a report's custom step: every check that stands between an approved step and
 * the sandboxed runner, in the order they have to happen, and the run itself.
 *
 * A recipe's `custom` block (PR 4a) calls `runCustomStepForReport`; this module is the one place that
 * decides whether a step may run at all. It is not a block runner and it registers nothing: PR 4a wires
 * the block type to this function, and this module imports nothing under `mail/`, so no path from here
 * can reach a send.
 *
 * The order, and why:
 *   a. `runnableStep`: the NEWEST revision of that step key must be approved, sealed, and its assets
 *      the ones on disk. Anything else is `step_waiting` with the one sentence an owner reads.
 *   b. the files and the hosts the approval covers are re-checked NOW: an asset swapped under it is
 *      `asset_changed`, a host whose seal no longer verifies is `host_unverified`. A step never runs
 *      with an asset or a host the owner did not approve.
 *   c. the cap: a run that is not the schedule counts ONE `extra_step_runs` for the report's day, taken
 *      with one conditional increment (`claimExtraStepRun`), and a claim that finds the cap used up is
 *      `cap_reached`. A manual run and a bot-requested preview both count; the scheduled run does not.
 *      The claim is taken HERE, after (a) and (b), because a step that is still waiting, or whose asset
 *      or host no longer verifies, never runs and so spends nothing. A run executor
 *      (`blocks/run-recipe.js`) hands its own claim for the whole run as `claimExtraStep` together with
 *      its `CLAIMED_BY_EXECUTOR` token (claim-token.js) as `claimToken`: the pair means this run already
 *      has a claim to spend (it also goes to a credentialed `http_json` block), so it is used instead of
 *      a second one. Either half alone is not that pair, `true` included, and a caller that hands neither
 *      takes its own claim.
 *   d. the bundle dir is written FRESH from the approved `files_json`, every path validated again here,
 *      into a 0700 tmp dir that is removed whatever happens.
 *   e. `ensureEnv`: the per-report, per-language env, built walled if it is not there yet.
 *   f. `runCustomStep`: the walled run. A `no_wall` answer notifies the owner AT MOST once per report
 *      per day (a `report_state` row keyed by the day is the dedupe), because one broken computer is one
 *      notice and not one per run.
 *
 * `trigger` decides whether a run counts against the day's `extra_step_runs` cap. This module cannot
 * tell a scheduled run from a manual one itself: its one caller, the `custom` block (blocks/custom.js),
 * passes the trigger of the SERVER-SIDE run row (`ctx.run.trigger`), never a recipe's or caller's word.
 *
 * THE STEP'S STATE (step-state.js): the caller hands the step's stored state as `state` and it reaches
 * the step's stdin `{input, state, params}`; a step that has none stored gets `null`. This module only
 * carries the value in. What the step answers as `output.state` is returned untouched in `output`, and
 * whether it is stored (scheduled runs only, successful step, JSON within the byte cap, under
 * `step_state:<blockId>`) is the custom block's decision, not this module's.
 *
 * Every error text this module returns passes through `redactSecrets` with this instance's secret
 * values, and no branch of it ever answers with a message from a child process.
 *
 * THE ONE THING A FAILED STEP MAY SAY ABOUT ITSELF (`detail`): a failed run used to be a bare code word
 * (`exit_nonzero`), which told an owner nothing about why. The runner already keeps a redacted stderr
 * tail (`STDERR_MAX_BYTES`), so a failure answer carries the LAST `STEP_STDERR_TAIL_CHARS` (600)
 * characters of it as `detail`, redacted AGAIN here with the same `redact`, with every control character
 * turned into a space and runs of whitespace collapsed to one: a stack trace becomes one readable line
 * that cannot carry an escape sequence into a log. `detail` is for the run's block log only (the custom
 * block carries it onto the entry it records); it is never a document section and never a mail body, and
 * a SUCCESS never carries one at all.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

import { dayInTz, getCaps, claimExtraStepRun } from "./caps.js";
import { CLAIMED_BY_EXECUTOR } from "./claim-token.js";
import {
  STEP_MAX_BUNDLE_BYTES,
  STEP_KEY_RE,
  injectRulesFor,
  runnableStep,
  verifyAssetOnDisk,
  verifyHost,
} from "./steps.js";
import { resolveCrowHome } from "../../shared/crow-home.js";
import { redactSecrets } from "../../shared/redact-secrets.js";
import { getSecretValues } from "../../shared/secret-values.js";
import { ensureEnv as ensureEnvFor } from "../../../scripts/report-steps/env.mjs";
import { NO_WALL_CODE, NO_WALL_TEXT, runCustomStep } from "../../../scripts/report-steps/runner.mjs";

/** The sentence an owner reads while a step's newest revision is not approved (the plan's words). */
export const stepWaitingText = (stepKey) => `Step ${stepKey} is waiting for your OK`;

/** How much of a failed step's stderr tail the run's block log keeps. */
export const STEP_STDERR_TAIL_CHARS = 600;

/** Every control character: C0, DEL, C1 and the two separators that break a log line. */
const CONTROL_CHARS_ALL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/**
 * A step's stderr as a block log may carry it: redacted again with this module's `redact`, every control
 * character turned into a space, whitespace collapsed to single spaces, and only the LAST
 * `STEP_STDERR_TAIL_CHARS` characters kept (the tail is where the reason is; the head is usually the
 * step's own chatter). A value that is not a string, or that is only whitespace, is no detail at all.
 *
 * @param {*} value the runner's already-redacted `stderr`
 * @param {(text: string) => string} [redact] this module's redactor for the values in play
 * @returns {string} one line, at most `STEP_STDERR_TAIL_CHARS` characters, or `""`
 */
export function stderrTailOf(value, redact) {
  if (typeof value !== "string" || value === "") return "";
  const scrubbed = typeof redact === "function" ? String(redact(value)) : value;
  return scrubbed
    .replace(CONTROL_CHARS_ALL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-STEP_STDERR_TAIL_CHARS)
    .trim();
}

/** A file path inside a bundle: relative, POSIX, no `..`, no leading `/`, no control character. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/;
const FILE_PATH_MAX = 200;

const fail = (code) => {
  const err = new Error(code);
  err.code = code;
  return err;
};

/** This instance's home, from the deps seam or the environment. */
function homeOf(deps) {
  if (typeof deps.crowHome === "function") {
    const value = deps.crowHome();
    if (typeof value === "string" && value) return value;
  }
  if (typeof deps.crowHome === "string" && deps.crowHome) return deps.crowHome;
  return resolveCrowHome();
}

/** The literal secret values an error text is scrubbed with. */
function secretsOf(deps) {
  if (typeof deps.getSecrets === "function") {
    try {
      const list = deps.getSecrets();
      if (Array.isArray(list)) return list;
    } catch {
      /* fall through to this instance's list */
    }
  }
  try {
    return getSecretValues();
  } catch {
    return [];
  }
}

/**
 * The day a cap is counted against: the caller's (`deps.day`), else today in the caller's zone
 * (`deps.timeZone`), else UTC. A cap counter must never throw because a stored zone stopped being valid,
 * and `dayInTz` already answers UTC for a zone it cannot read.
 */
function dayOf(deps, now) {
  if (typeof deps.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(deps.day)) return deps.day;
  return dayInTz(now, typeof deps.timeZone === "string" ? deps.timeZone : undefined);
}

/**
 * Write one bundle's files into a fresh dir, with every path validated AGAIN here: a row changed under
 * an approval, a crafted `files_json` or a path that resolves out of the dir writes nothing at all.
 *
 * @param {object|Map<string, string>} files path -> text, as `runnableStep` answers it
 * @param {string} dir
 * @returns {number} the bytes written
 * @throws {Error} `bad_input` for a path or a content this refuses, `too_large` past the bundle cap
 */
export function writeBundleDir(files, dir) {
  if (typeof dir !== "string" || !isAbsolute(dir)) throw fail("bad_input");
  let entries;
  if (files instanceof Map) entries = [...files.entries()];
  else if (files && typeof files === "object" && !Array.isArray(files)) entries = Object.entries(files);
  else throw fail("bad_input");
  if (entries.length === 0) throw fail("bad_input");
  const root = resolve(dir);
  let bytes = 0;
  for (const [path, content] of entries) {
    if (typeof path !== "string" || !path || path.length > FILE_PATH_MAX) throw fail("bad_input");
    if (CONTROL_CHARS.test(path) || path.includes("\\") || path.startsWith("/") || path.endsWith("/")) {
      throw fail("bad_input");
    }
    for (const segment of path.split("/")) {
      if (!segment || segment === "." || segment === "..") throw fail("bad_input");
    }
    if (typeof content !== "string") throw fail("bad_input");
    const target = resolve(root, path);
    if (target !== root && !target.startsWith(root.endsWith(sep) ? root : root + sep)) throw fail("bad_input");
    if (target === root) throw fail("bad_input");
    bytes += Buffer.byteLength(content, "utf8");
    if (bytes > STEP_MAX_BUNDLE_BYTES) throw fail("too_large");
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
  }
  return bytes;
}

/**
 * The owner's one notice a day for a step that cannot run on this Crow. The `report_state` row is the
 * dedupe AND the claim: the insert is the only thing that decides, so two runs that reach it at once
 * produce one notice. No notifier means nothing is written at all.
 */
async function notifyNoWallOnce(db, deps, reportId, day, now) {
  const notify = deps.notifyOwner;
  if (typeof notify !== "function") return;
  const key = "step_no_wall:" + day;
  let claimed = false;
  try {
    const written = await db.execute({
      sql: `INSERT INTO report_state (report_id, key, value_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(report_id, key) DO NOTHING`,
      args: [reportId, key, JSON.stringify({ code: NO_WALL_CODE, day }), now],
    });
    claimed = Number(written?.rowsAffected ?? 0) === 1;
  } catch {
    return;
  }
  if (!claimed) return;
  try {
    await notify({ title: NO_WALL_TEXT, body: null, reportId });
  } catch {
    // A notice that cannot be written is not a run that must fail: the row already says it was sent.
  }
}

/**
 * The run executor's own claim, when it handed one: its token AND its function, or null. The token is
 * the value only the executor mints, and the function is what makes the run's total one however many
 * counting blocks it has; either half alone is worth nothing.
 *
 * @param {*} claimToken the `claimToken` argument
 * @param {*} claimExtraStep the `claimExtraStep` argument
 * @returns {null|(() => Promise<boolean>)} the run's claim, or null for a caller that takes its own
 */
function executorClaimOf(claimToken, claimExtraStep) {
  if (claimToken !== CLAIMED_BY_EXECUTOR) return null;
  return typeof claimExtraStep === "function" ? claimExtraStep : null;
}

/**
 * Run one approved custom step of one report.
 *
 * @param {object} db
 * @param {object} deps the seam: `runStep` (the runner), `ensureEnv`, `notifyOwner`, `day`, `timeZone`,
 *   `now`, `crowHome`, `getSecrets`, plus everything the approvals and the runner take (`loadSeed`,
 *   `secrets`, `extraSecrets`, `nodeBin`, `prlimit`, ...). `relayOptions` and `testSeams` are NOT
 *   forwarded to the runner: they belong to a test harness that calls `runCustomStep` directly.
 * @param {{report: object, stepKey: string, input?: any, params?: any, trigger?: string, state?: any,
 *   claimToken?: symbol|object, claimExtraStep?: function}} run `claimToken` counts only as
 *   `CLAIMED_BY_EXECUTOR`, and only together with `claimExtraStep`
 * @returns {Promise<{ok: true, output: object}|
 *   {ok: false, code: string, error: string, detail?: string}>} `detail` is the kept, redacted stderr
 *   tail of a FAILED step: one flattened line of at most `STEP_STDERR_TAIL_CHARS` characters, for the
 *   run's block log and never for a document, a mail body or a success answer
 */
export async function runCustomStepForReport(db, deps = {}, {
  report, stepKey, input, params, trigger, claimToken, claimExtraStep, state,
} = {}) {
  const seam = deps && typeof deps === "object" ? deps : {};
  const reportId = report && typeof report.id === "string" ? report.id : null;
  const redact = (value) => redactSecrets(String(value == null ? "" : value), secretsOf(seam));
  let bundleDir = null;
  try {
    if (!reportId) return { ok: false, code: "bad_input", error: "bad_input" };
    if (typeof stepKey !== "string" || !STEP_KEY_RE.test(stepKey)) {
      return { ok: false, code: "bad_input", error: "bad_input" };
    }
    const now = Number(typeof seam.now === "function" ? seam.now() : Date.now()) || Date.now();
    const home = homeOf(seam);
    // The approvals module reads its home and its clock the same way this module does.
    const stepDeps = { ...seam, crowHome: home };

    // (a) The newest revision must be approved and sealed, and its assets the ones on disk.
    const runnable = await runnableStep(db, stepDeps, reportId, stepKey);
    if (!runnable || runnable.ok !== true) {
      return { ok: false, code: "step_waiting", error: stepWaitingText(stepKey) };
    }
    const step = runnable.step;

    // (b) The assets and the hosts the approval covers, checked again now.
    const assetsDir = join(home, "reports", reportId, "assets");
    for (const asset of Array.isArray(step.assets) ? step.assets : []) {
      const verified = await verifyAssetOnDisk(stepDeps, {
        report_id: reportId,
        name: asset.name,
        sha256: asset.sha256,
      });
      if (!verified) return { ok: false, code: "asset_changed", error: "asset_changed" };
    }
    const { rows: hostRows } = await db.execute({
      sql: "SELECT report_id, host, state, approval_nonce, approval_seal FROM report_hosts WHERE report_id = ?",
      args: [reportId],
    });
    const egressAllow = [];
    for (const row of hostRows) {
      if (row.state !== "approved") continue;
      if (!(await verifyHost(db, stepDeps, row))) return { ok: false, code: "host_unverified", error: "host_unverified" };
      egressAllow.push(String(row.host));
    }
    const injectRules = await injectRulesFor(db, stepDeps, { reportId });

    // (c) One extra step run for anything that is not the schedule, taken HERE — after (a) and (b) — so a
    // step that is still waiting, or whose asset or host no longer verifies, spends nothing. A run
    // executor's own claim is used when it handed the token and the claim together; anything else takes
    // its own.
    const day = dayOf(seam, now);
    if (trigger !== "schedule") {
      const executorClaim = executorClaimOf(claimToken, claimExtraStep);
      if (executorClaim) {
        // The run's one claim: false when this run already spent it, and `cap_reached` when it is
        // refused, which the block reports as the run's cap error.
        await executorClaim();
      } else {
        const caps = await getCaps(db);
        const claimed = await claimExtraStepRun(db, {
          reportId,
          day,
          max: caps.maxExtraStepRunsPerReportDay,
        });
        if (!claimed) return { ok: false, code: "cap_reached", error: "cap_reached" };
      }
    }

    // (d) The bundle dir, written fresh, removed whatever happens.
    bundleDir = mkdtempSync(join(osTmpdir(), "crow-report-step-bundle-" + process.pid + "-"));
    writeBundleDir(step.files, bundleDir);

    // (e) The env.
    const envFn = typeof seam.ensureEnv === "function" ? seam.ensureEnv : ensureEnvFor;
    const env = await envFn({
      reportId,
      language: step.language,
      requirements: step.requirements,
      crowHome: home,
      deps: seam,
    });
    if (!env || env.ok !== true) {
      const code = env && typeof env.code === "string" ? env.code : "env_failed";
      if (code === NO_WALL_CODE) {
        await notifyNoWallOnce(db, seam, reportId, day, now);
        return { ok: false, code: NO_WALL_CODE, error: NO_WALL_TEXT };
      }
      return { ok: false, code, error: code };
    }

    // (f) The run. The sandbox plan binds the report's assets folder and refuses one that does not
    // exist (scripts/report-steps/plan.mjs realDir), and only an asset upload ever made it, so a step
    // with no assets could never run: it is made here, empty and owner-only, when it is missing.
    mkdirSync(assetsDir, { recursive: true, mode: 0o700 });
    const runFn = typeof seam.runStep === "function" ? seam.runStep : runCustomStep;
    // The runner's seams are a test harness's (`relayOptions` can carry a socket override,
    // `testSeams` unlocks the rest): a gateway caller never hands them on, so no caller can widen the
    // egress list or the credential rules this run owns.
    const runSeam = { ...seam };
    delete runSeam.relayOptions;
    delete runSeam.testSeams;
    const result = await runFn({
      reportId,
      stepKey,
      input,
      // The step's own stored state, read by the custom block (never a seam's word); never stored yet is null.
      state: state === undefined ? null : state,
      params,
      timeoutMs: seam.timeoutMs,
      memoryMb: seam.memoryMb,
      deps: {
        ...runSeam,
        language: step.language,
        entry: step.entry,
        envDir: env.dir,
        uvCacheDir: env.cacheDir,
        bundleDir,
        assetsDir,
        assetBinds: (Array.isArray(step.assets) ? step.assets : []).map((asset) => ({
          name: asset.name,
          path: asset.path,
        })),
        egressAllow,
        injectRules,
        home,
      },
    });
    if (!result || result.ok !== true) {
      const code = result && typeof result.code === "string" ? result.code : "exit_nonzero";
      if (code === NO_WALL_CODE) {
        await notifyNoWallOnce(db, seam, reportId, day, now);
        return { ok: false, code: NO_WALL_CODE, error: NO_WALL_TEXT };
      }
      const failure = { ok: false, code, error: redact(code) };
      // Why it failed: the runner's already-redacted stderr, redacted AGAIN here, cut to its tail and
      // flattened to one line. The custom block carries it onto the run's block-log entry; a success
      // answer never carries one (the branch above returns `{ok: true, output}` and nothing else).
      const detail = stderrTailOf(result && result.stderr, redact);
      if (detail) failure.detail = detail;
      return failure;
    }
    return { ok: true, output: result.output };
  } catch (err) {
    // Nothing a child or a filesystem says is handed on raw: the code word is the answer, redacted.
    const code = err && typeof err.code === "string" && err.code ? err.code : "exit_nonzero";
    return { ok: false, code, error: redact(code) };
  } finally {
    if (bundleDir) {
      try { rmSync(bundleDir, { recursive: true, force: true }); } catch { /* already gone */ }
    }
  }
}