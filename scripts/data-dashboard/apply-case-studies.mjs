/**
 * `convert-case-studies --apply` — the OWNER CLI half that writes DRAFT DASHBOARDS into this instance's
 * LIVE crow.db (plan 64/T7, the conversion of the old Data Dashboard case studies into Crow dashboards).
 *
 * THIS IS AN OWNER CLI, TIER A. It is ordinary same-uid code: a process running as this Crow's own user (an
 * UNCONTAINED bot, a shell in the same account) could run it too, exactly like the other owner CLIs
 * (`scripts/cli/bot-def-reapprove.mjs`, `scripts/cli/sync-outbox-review.mjs`). It is not reachable from any
 * bot surface: no MCP registry entry, no bundle manifest and nothing under `scripts/pi-bots/` names it, so a
 * CONTAINED bot cannot call it at all. It writes N draft dashboards, each under the OWNER'S keychain seal.
 *
 * The blocks it writes are the ones `convert-case-studies.mjs` builds for the dry run (`buildStudyPlan`), so
 * the plan the operator reads before the write is the plan that lands. The dry run works on a BACKUP COPY;
 * this half works on `$CROW_HOME/data/crow.db` and nothing else, in this order:
 *
 *   1. THE TARGET. `CROW_HOME` must be set (never guessed). The target is `$CROW_HOME/data/crow.db`, resolved
 *      with `realpath`; a resolution that is not that plain path (a link to some other file) is refused, and so
 *      is a target whose own `(dev, ino)` cannot be read — fail closed, because a file nobody can identify
 *      cannot be pinned. Apply names NO database of its own (the CLI refuses `--db` with `--apply`), and a
 *      `--columns-from` too: that option names a COPY of a dataset file, and apply reads the LIVE one (step 3).
 *   2. ONE CLIENT. The live database is opened with `createDbClient` (`servers/db.js`) — the one client every
 *      other owner CLI uses, with its 30 s busy timeout — and the old tables are read with SELECTs only. That
 *      is the only writable SQLite handle in this process. The read-only handles of step 3 are the SAME SQLite
 *      package, loaded through `servers/db.js`'s OWN module resolution (`createRequire` from that URL —
 *      `convert-case-studies.mjs` `readOnlyDatabasePath`, which a test pins to the file that client resolves), so
 *      there is never a second SQLite build in this process.
 *   3. CHART COLUMNS COME FROM THE LIVE PROJECT'S DATASET, never from a guess. A chart whose config names no
 *      axis is only plannable when its query's column names are known, and apply must plan what the owner
 *      reviewed (on the real data that is the difference between 296 blocks and 292, with different axes).
 *      So `--database`'s file is resolved in EACH study's own project folder —
 *      `<CROW_HOME>/data/projects/<projectId>/databases/<name>`, by the dataset block's rule
 *      (`servers/gateway/reports/blocks/sources/dataset.js`; see `liveDatasetPath`) — opened
 *      `readonly: true, fileMustExist: true`, and only its COLUMN NAMES are read (`SELECT * FROM (<sql>)
 *      LIMIT 0`, prepared, never stepped). Every one of those handles is closed before the first write.
 *   4. THE SEAL MUST EXIST. `approvals.ownerSaveRecipe` saves a revision WITHOUT its owner seal when the
 *      keychain key is missing (`authorSealForSave` swallows `keychain_key_missing`), which would leave
 *      dashboards nobody can prove the owner wrote. So the seed is loaded first, through the same seed path
 *      the approvals deps use (`approvalInternals.seedOf` over `buildApprovalsDeps()`); if it is not readable
 *      this refuses, with one line, having written nothing. After each save `authorSealed === true` is
 *      required; anything else stops the run there.
 *   5. THE PLAN DIGEST MUST MATCH. The plan is printed (step 7) with its `Plan digest:` — sha256 over its
 *      studies, titles and ordered blocks, the recipe that would be saved, plus the parts of a study that is
 *      split into several dashboards — and this module recomputes that digest from the plan it has just built.
 *      Unless `--plan-digest` equals it, the run REFUSES, printing both
 *      digests, with nothing written and NO BACKUP: the dashboards land only for the plan the owner saw, and a
 *      database that moved between the dry run and the apply is a refusal instead of a silent difference.
 *   5b. THE DASHBOARD BLOCK LIMIT, AND THE SPLIT. A recipe is capped at `MAX_RECIPE_BLOCKS` (the reports
 *      store's own constant), and the store refuses one above it (`bad_recipe: too_many_blocks`). A study whose
 *      block list is over the limit becomes SEVERAL dashboards, cut only at section boundaries (the plan's own
 *      `parts`); a study that CANNOT be split — one section alone over the limit, or a block whose settings
 *      name a block id that landed in another part — is refused for the WHOLE run right after the digest
 *      matches and BEFORE the backup and the first write, so a run that would stop half way does not start at
 *      all. A study (or a part) the ledger already records as done is skipped, never judged.
 *   6. BACKUP. Before the first write, `VACUUM INTO <CROW_HOME>/backups/crow.db.case-study-conversion.<UTC
 *      stamp>` through the same client, mode 0600, refused when that file already exists. SQLite creates the
 *      file under the process umask, and an EXISTING `<CROW_HOME>/backups` keeps its own mode (mkdir never
 *      changes one), so the umask is narrowed to 077 around the VACUUM and put back afterwards, with the
 *      chmod kept as a second safeguard. The directory is refused BEFORE the VACUUM — nothing written — when
 *      it is a symlink or is not owned by this instance's own uid; a 0775 directory of ours is fine, because
 *      the umask decides the file. The path is printed. A run with nothing to write takes no backup.
 *   7. THE PLAN, PRINTED. The same block builder answers the plan (old tables read from the live database),
 *      and it is printed before any write, study by study: title, block list, every section that could not be
 *      converted and why.
 *   8. RE-CHECK, THEN WRITE. Immediately before the first INSERT the target's `realpath` and `(dev, ino)` are
 *      compared with the values taken in step 1; a target that moved (a swapped file, a symlink planted over
 *      it) refuses with nothing written. Per UNIT — one study, or one part of a split study — the run then
 *      writes EXACTLY TWO things: the `reports` row (`createReport`, `deliveryMode: "dashboard"`, `botId:
 *      null`, so it is born a draft dashboard, titled with the part's own title) and the owner's own recipe save
 *      (`ownerSaveRecipe`, `actor: {kind: "owner"}`) of THAT unit's blocks. No settings, no recipients, no
 *      schedule, no preview, no go-live, no delivery — and never a row in `data_case_studies` or
 *      `data_case_study_sections`, which this module only ever SELECTs. A study whose project is missing
 *      cannot become a report (a report always names its project), so it is recorded `missing_project` and
 *      the rest still run. A failure AFTER `createReport` leaves that report as the empty draft it was
 *      created as (a draft with no saved revision is invisible as a dashboard, and no ledger entry claims
 *      it), and the run STOPS there — the unsealed branch does the same — printing the draft to delete and
 *      starting no further study, never a second, half-built one.
 *   9. THE LEDGER. `<CROW_HOME>/secrets/case-study-conversion.json` (0600, in the existing 0700 secrets dir,
 *      through the shared engine `servers/shared/host-ledger.js` and its cross-process lock) gets one entry per
 *      UNIT — `{studyId, reportId, rev, convertedAt}`, plus `part: <n>` for a split study's part — written and
 *      fsynced BEFORE the next unit starts. The key is `"<studyId>"` for an unsplit study (the form every
 *      ledger written before the split existed carries) and `"<studyId>#<part>"` for a part, each part
 *      recorded right after its own save, so a re-run resumes PER PART: a recorded part is skipped, and only
 *      the parts not yet recorded are created. A unit already in the ledger is SKIPPED, and its dashboard must
 *      still exist (a ledgered unit whose dashboard was deleted refuses the run; nothing is silently
 *      recreated). A corrupt or unreadable ledger refuses the whole run, so a conversion never "starts over",
 *      and a partial run resumes on the next one.
 *
 * RUN ONE CONVERSION AT A TIME, AND MEAN IT. The ledger's own cross-process lock makes each append whole, but
 * two runs would still each create their own drafts (the second one's ledger write answers `ledger_conflict`,
 * naming both dashboards). So the WHOLE apply holds one run lock — `<CROW_HOME>/secrets/
 * case-study-conversion.json.run.lock`, created `O_EXCL` and holding this run's pid — from just before the
 * live database is opened until the run ends, and releases it in a `finally`. A second run refuses BEFORE the
 * backup and before any write, naming the lock file. A lock left by a pid that is no longer running is
 * STALE: it is reported (with its path and that pid) and left exactly where it is, never taken over — the
 * operator removes it once they are sure no conversion is running.
 *
 * WHY A LEDGER RATHER THAN A SEARCH: a report row carries no trace of which case study it came from (the
 * conversion writes no such column, on purpose), so a re-run cannot recognize its own work in crow.db alone.
 * The ledger is that record, and it lives outside crow.db because crow.db is bound read-write into every
 * contained bot.
 */
import {
  closeSync, chmodSync, constants as fsConstants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { createDbClient } from "../../servers/db.js";
import { buildApprovalsDeps } from "../../servers/gateway/reports/approvals-deps.js";
import { approvalInternals, ownerSaveRecipe } from "../../servers/gateway/reports/approvals.js";
import { DASHBOARD_DELIVERY_MODE } from "../../servers/gateway/reports/delivery-mode.js";
import { createReport } from "../../servers/gateway/reports/store.js";
import { readLedgerFile, updateLedger } from "../../servers/shared/host-ledger.js";
import { ensureSecretsDir } from "../../servers/shared/secrets-dir.js";
import {
  buildPlan, formatReport, liveColumnsReader, readCaseStudiesLive, recipeOf, recipeRefusals,
  splitProblemText, splitProblemsOf,
} from "./convert-case-studies.mjs";

/** The report's owner: the instance owner's label, never a bot and never a person's name. */
export const OWNER_LABEL = "owner";

/** The longest a report title may be; `createReport` only needs a non-empty one, so this is a trim. */
export const TITLE_MAX = 200;

/** The live database, relative to this instance's home: the ONE target apply mode writes. */
export const LIVE_DB_RELATIVE = join("data", "crow.db");

/** The host ledger's file name inside `<CROW_HOME>/secrets/`. */
export const CONVERSION_LEDGER_FILENAME = "case-study-conversion.json";

/** The backup's name prefix inside `<CROW_HOME>/backups/` (the UTC stamp is appended). */
export const BACKUP_PREFIX = "crow.db.case-study-conversion";

/** A refusal this module makes: `code` is a fixed word, `message` is the English sentence. */
function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/* ---------------------------------------------------------------------------------- the target */

/** A file's identity on this box, `(dev, ino)` as one comparable string, or `null` when it cannot be read. */
export function fileIdentity(filePath) {
  try {
    // BigInt: an inode is a 64-bit number, and two files must never compare equal through a rounded double.
    const stat = statSync(filePath, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return null;
  }
}

/**
 * This instance's live database: `$CROW_HOME/data/crow.db`, resolved and pinned.
 *
 * @param {string} [home] `CROW_HOME` (the caller passes it so a test can name a fake home)
 * @returns {{home: string, path: string, identity: string}}
 * @throws {Error} `crow_home_unset`, `crow_home_missing`, `target_missing`, `target_not_own_db`,
 *   `target_unreadable`
 */
export function liveTargetOf(home) {
  const given = typeof home === "string" ? home.trim() : "";
  if (!given) {
    throw fail(
      "crow_home_unset",
      "CROW_HOME is not set: refusing to guess which Crow instance to convert. Set CROW_HOME to this"
      + " instance's home. Nothing was written.",
    );
  }
  let homeReal;
  try {
    homeReal = realpathSync(resolve(given));
  } catch {
    throw fail("crow_home_missing", `CROW_HOME=${given} does not exist. Nothing was written.`);
  }
  const path = join(homeReal, LIVE_DB_RELATIVE);
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw fail("target_missing", `${path} does not exist: this instance has no crow.db to convert. Nothing was written.`);
  }
  if (real !== path) {
    throw fail(
      "target_not_own_db",
      `refusing ${path}: it resolves to ${real}, not this instance's own crow.db. Nothing was written.`,
    );
  }
  const identity = fileIdentity(path);
  if (!identity) {
    throw fail(
      "target_unreadable",
      `refusing ${path}: its file identity (dev, ino) could not be read, so it cannot be pinned.`
      + " Nothing was written.",
    );
  }
  return { home: homeReal, path, identity };
}

/** Is the target still the same file (same realpath, same `(dev, ino)`)? */
export function targetMatches(target) {
  let real = null;
  try {
    real = realpathSync(target.path);
  } catch {
    return false;
  }
  return real === target.path && fileIdentity(target.path) === target.identity;
}

/* ---------------------------------------------------------------------------------- the backup */

/**
 * A UTC stamp for the backup's name: `20261204T223432123Z` (millisecond precision, so an immediate re-run
 * after an interrupted one gets its own file instead of being refused by its own backup).
 */
export function backupStamp(now) {
  const at = now instanceof Date ? now : new Date(now);
  return at.toISOString().replace(/[-:.]/g, "");
}

/** `<home>/backups/crow.db.case-study-conversion.<UTC stamp>` for one moment. */
export function backupPathOf(home, now) {
  return join(home, "backups", `${BACKUP_PREFIX}.${backupStamp(now)}`);
}

/**
 * Copy the live database through the SAME client, with `VACUUM INTO` (a consistent copy, no page-by-page
 * locking), into a new 0600 file. Refused when the file is already there: two runs in one second must never
 * overwrite the only backup of the first.
 *
 * The FILE'S MODE is decided by the process umask, not by SQLite: a real `<CROW_HOME>/backups` can already
 * be 0775 (mkdir's mode never changes an existing directory), so the copy would be born 0664 and only become
 * 0600 at the chmod a moment later. The umask is therefore narrowed to 077 `around the VACUUM` and the
 * previous umask is put back in `finally`, whatever the VACUUM does; the chmod stays as a second safeguard.
 *
 * The DIRECTORY is checked before the VACUUM (nothing is written by a refusal): a symlink is refused (the
 * copy would land wherever it points) and so is a directory that is not this uid's. Group/world WRITABLE is
 * deliberately not a refusal on its own — a 0775 `backups` is an ordinary install — because the umask covers
 * the file.
 *
 * `executeMultiple` (not `execute`): `VACUUM` is not a statement a prepared handle should carry, and
 * `executeMultiple` is the same client's own path to the underlying handle.
 *
 * @param {{executeMultiple: (sql: string) => Promise<unknown>}} db the `createDbClient` client
 * @param {string} home this instance's home
 * @param {{now?: Date}} [options]
 * @returns {Promise<string>} the backup's path
 * @throws {Error} `backup_exists`, `backup_dir_failed`, `backup_dir_unreadable`, `backup_dir_symlink`,
 *   `backup_dir_not_directory`, `backup_dir_not_owned`
 */
export async function backupLiveDb(db, home, { now = new Date() } = {}) {
  const dest = backupPathOf(home, now);
  if (existsSync(dest)) {
    throw fail(
      "backup_exists",
      `refusing: the backup ${dest} already exists. Wait a second and run again. Nothing was written.`,
    );
  }
  const backupsDir = join(home, "backups");
  try {
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  } catch (failure) {
    throw fail(
      "backup_dir_failed",
      `refusing: the backup directory ${backupsDir} could not be created`
      + ` (${failure?.code || failure?.message || "unknown error"}). Nothing was written.`,
    );
  }
  let directory;
  try {
    directory = lstatSync(backupsDir);
  } catch (failure) {
    throw fail(
      "backup_dir_unreadable",
      `refusing: the backup directory ${backupsDir} could not be read`
      + ` (${failure?.code || failure?.message || "unknown error"}). Nothing was written.`,
    );
  }
  if (directory.isSymbolicLink()) {
    throw fail(
      "backup_dir_symlink",
      `refusing: the backup directory ${backupsDir} is a symlink, so a full copy of crow.db would land`
      + " wherever it points. Replace it with a real directory, then run this again. Nothing was written.",
    );
  }
  if (!directory.isDirectory()) {
    throw fail(
      "backup_dir_not_directory",
      `refusing: ${backupsDir} is not a directory, so the backup cannot be written there. Nothing was written.`,
    );
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && directory.uid != null && directory.uid !== uid) {
    throw fail(
      "backup_dir_not_owned",
      `refusing: the backup directory ${backupsDir} is not owned by this instance's own user (it is uid`
      + ` ${directory.uid}, this process runs as ${uid}), so a full copy of crow.db is not written into it.`
      + " Nothing was written.",
    );
  }
  // A path literal: `VACUUM INTO` takes a value, so a quote is doubled (never spliced raw).
  const statement = `VACUUM INTO '${dest.replace(/'/g, "''")}'`;
  const previousUmask = process.umask(0o077);
  try {
    await db.executeMultiple(statement);
    // The second safeguard, kept after the umask: a backup is never group- or world-readable.
    chmodSync(dest, 0o600);
  } finally {
    process.umask(previousUmask);
  }
  return dest;
}

/* --------------------------------------------------------------------------------- the ledger */

/** `<home>/secrets/case-study-conversion.json`. */
export function conversionLedgerPathOf(home) {
  return join(home, "secrets", CONVERSION_LEDGER_FILENAME);
}

/**
 * The ledger's SCHEMA (the shared engine owns the file handling, this owns the shape):
 * `{v: 1, studies: {"<studyId>": {studyId, reportId, rev, convertedAt}}}` for an unsplit study, and
 * `{"<studyId>#<part>": {studyId, part, reportId, rev, convertedAt}}` for one part of a split study.
 *
 * Anything else — a different version, a key that is not a study id (or `<studyId>#<part>`), a key that does
 * not match the entry's own `studyId`/`part`, a report id that is not text, a revision that is not a whole
 * number of at least 1, a missing timestamp — is `corrupt`, and the engine refuses to write over it. "There is
 * no ledger yet" (`null`) is an empty ledger: that is a first run. The `"<studyId>"` form is exactly what every
 * ledger written before a study could be split carries, and it is read unchanged.
 *
 * @param {object|null} doc
 * @returns {{state?: {studies: Map<string, object>}, corrupt?: boolean}}
 */
export function parseConversionLedger(doc) {
  if (doc == null) return { state: { studies: new Map() } };
  if (!isPlainObject(doc) || doc.v !== 1 || !isPlainObject(doc.studies)) return { corrupt: true };
  const studies = new Map();
  for (const [key, value] of Object.entries(doc.studies)) {
    if (!isPlainObject(value)) return { corrupt: true };
    const parsed = parseLedgerKey(key);
    if (!parsed) return { corrupt: true };
    // The key and the entry must name the same unit: `"1"` is not `"01"`, and `"1#2"` is not a study alone.
    if (String(value.studyId) !== String(parsed.studyId)) return { corrupt: true };
    let part = null;
    if (value.part !== undefined && value.part !== null) {
      part = Number(value.part);
      if (!Number.isInteger(part) || part < 1) return { corrupt: true };
    }
    if (part !== parsed.part) return { corrupt: true };
    const rev = Number(value.rev);
    if (typeof value.reportId !== "string" || value.reportId === "") return { corrupt: true };
    if (!Number.isInteger(rev) || rev < 1) return { corrupt: true };
    if (typeof value.convertedAt !== "string" || value.convertedAt === "") return { corrupt: true };
    const entry = {
      studyId: parsed.studyId, reportId: value.reportId, rev, convertedAt: value.convertedAt,
    };
    if (part !== null) entry.part = part;
    studies.set(key, entry);
  }
  return { state: { studies } };
}

/**
 * The ledger key of one unit of work: `"<studyId>"` for a study converted as ONE dashboard, and
 * `"<studyId>#<part>"` for one part of a split study.
 */
export function ledgerKeyOf(studyId, part = null) {
  return part == null ? String(studyId) : `${studyId}#${part}`;
}

/** A ledger key parsed back into `{studyId, part}` (`part` null for a whole study), or null when it is none. */
export function parseLedgerKey(key) {
  const match = /^(\d+)(?:#(\d+))?$/.exec(String(key));
  if (!match) return null;
  const studyId = Number(match[1]);
  if (!Number.isSafeInteger(studyId) || studyId < 1) return null;
  if (match[2] === undefined) return { studyId, part: null };
  const part = Number(match[2]);
  if (!Number.isSafeInteger(part) || part < 1) return null;
  return { studyId, part };
}

/** Ledger keys in reading order: study id, then the whole study before its parts. */
function ledgerKeyOrder(left, right) {
  const a = parseLedgerKey(left);
  const b = parseLedgerKey(right);
  if (!a || !b) return String(left).localeCompare(String(right));
  return (a.studyId - b.studyId) || ((a.part ?? 0) - (b.part ?? 0));
}

/** One state as the document to persist (keys in reading order, so the file reads the same every time). */
export function ledgerDocOf(studies) {
  const out = {};
  for (const key of [...studies.keys()].sort(ledgerKeyOrder)) out[key] = studies.get(key);
  return { v: 1, studies: out };
}

/**
 * Read the ledger, hardened (0600, this user's, a regular file). A missing file is an empty ledger; a
 * corrupt, unsafe or unreadable one is a REFUSAL — the conversion never starts over on top of a ledger it
 * cannot understand, because the studies it already converted would be converted a second time.
 *
 * @param {string} ledgerPath
 * @returns {{exists: boolean, studies: Map<string, object>}}
 * @throws {Error} `ledger_corrupt`, `ledger_unreadable`
 */
export function readConversionLedger(ledgerPath) {
  let read;
  try {
    read = readLedgerFile(ledgerPath, { label: "case-study conversion ledger" });
  } catch (cause) {
    throw fail(
      "ledger_unreadable",
      `refusing: the conversion ledger ${ledgerPath} could not be read (${cause?.message ?? cause}).`
      + " Nothing was written.",
    );
  }
  if (read.unsafe || read.corrupt) {
    throw fail(
      "ledger_corrupt",
      `refusing: the conversion ledger ${ledgerPath} is ${read.unsafe ? "not a private regular file" : "corrupt"};`
      + " it is left untouched. Review it by hand (or restore it from this instance's backups) before converting."
      + " Nothing was written.",
    );
  }
  const parsed = parseConversionLedger(read.exists ? read.doc : null);
  if (parsed.corrupt) {
    throw fail(
      "ledger_corrupt",
      `refusing: the conversion ledger ${ledgerPath} does not have the shape this conversion writes`
      + ` ({v: 1, studies: {"<studyId>": {studyId, reportId, rev, convertedAt}} or`
      + ` "<studyId>#<part>": {studyId, part, reportId, rev, convertedAt}}); it is left untouched.`
      + " Nothing was written.",
    );
  }
  return { exists: read.exists, studies: parsed.state.studies };
}

/**
 * Append one unit's entry UNDER THE LEDGER'S OWN CROSS-PROCESS LOCK and fsync it (the shared engine's
 * atomic write: temp file, fsync, rename, directory fsync). `entry.part` (a split study's part number) selects
 * the `"<studyId>#<part>"` key; without it the entry keeps the plain `"<studyId>"` key. An entry that is
 * already there, unchanged, is a no-op; an entry that is already there naming a DIFFERENT report is a refusal
 * (two runs writing the same unit into two dashboards must never be recorded as one).
 *
 * @param {string} ledgerPath
 * @param {{studyId: number, part?: number, reportId: string, rev: number, convertedAt: string}} entry
 * @returns {{written: boolean}}
 */
export function recordConversion(ledgerPath, entry) {
  const key = ledgerKeyOf(entry.studyId, entry.part ?? null);
  return updateLedger(ledgerPath, (state) => {
    const existing = state.studies.get(key);
    if (existing) {
      if (existing.reportId !== entry.reportId) {
        throw fail(
          "ledger_conflict",
          `refusing: the conversion ledger ${ledgerPath} already records ${key} as`
          + ` dashboard ${existing.reportId}, not ${entry.reportId}. Review the ledger by hand.`,
        );
      }
      return { write: false, value: { written: false } };
    }
    const stored = { studyId: entry.studyId };
    if (entry.part != null) stored.part = entry.part;
    stored.reportId = entry.reportId;
    stored.rev = entry.rev;
    stored.convertedAt = entry.convertedAt;
    state.studies.set(key, stored);
    return { doc: ledgerDocOf(state.studies), value: { written: true } };
  }, { parse: parseConversionLedger, allowCreate: true, label: "case-study conversion ledger" });
}

/* ------------------------------------------------------------------------------------- the run lock */

/** The run lock's suffix inside `<CROW_HOME>/secrets/`: it sits beside the ledger it protects. */
export const RUN_LOCK_SUFFIX = ".run.lock";

/** `<home>/secrets/case-study-conversion.json.run.lock` — held for the WHOLE apply. */
export function runLockPathOf(home) {
  return `${conversionLedgerPathOf(home)}${RUN_LOCK_SUFFIX}`;
}

/**
 * Whether a process with this pid exists on this box. `EPERM` means it does (we just may not signal it), so a
 * lock held by another user's process is never called stale.
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (failure) {
    return failure?.code === "EPERM";
  }
}

/** The holder a lock file names (`{pid, at}`), or null when the file says nothing readable. */
function lockHolderOf(lockPath) {
  let raw;
  try { raw = readFileSync(lockPath, "utf8"); } catch { return null; }
  try {
    const doc = JSON.parse(raw);
    if (!isPlainObject(doc)) return null;
    const pid = Number(doc.pid);
    return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, at: typeof doc.at === "string" ? doc.at : "" };
  } catch {
    return null;
  }
}

/**
 * Take the ONE run lock, `O_EXCL`, with this run's pid in it (fsynced, so a crash cannot leave a half-written
 * lock that reads as no pid at all).
 *
 * A lock that is already there is NEVER taken over, whether its holder is alive (refuse: another conversion
 * run) or dead (refuse: `run_lock_stale`, naming the file and the pid, and telling the operator to remove it) —
 * an apply writes the owner's live dashboards, so resuming someone else's crashed run is the operator's
 * decision, not this script's.
 *
 * @param {string} lockPath `runLockPathOf(home)`
 * @param {{pid?: number, now?: () => Date}} [options]
 * @returns {{path: string, pid: number}}
 * @throws {Error} `run_locked`, `run_lock_stale`, `run_lock_failed`
 */
export function acquireRunLock(lockPath, { pid = process.pid, now = () => new Date() } = {}) {
  ensureSecretsDir(dirname(lockPath));
  let fd;
  try {
    fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
  } catch (failure) {
    if (failure?.code !== "EEXIST") {
      throw fail(
        "run_lock_failed",
        `refusing: the conversion run lock ${lockPath} could not be created`
        + ` (${failure?.code || failure?.message || "unknown error"}).`,
      );
    }
    const holder = lockHolderOf(lockPath);
    const holderPid = holder ? holder.pid : null;
    if (pidAlive(holderPid)) {
      throw fail(
        "run_locked",
        `refusing: another conversion run holds ${lockPath} (pid ${holderPid}). Wait for it to finish, then`
        + " run this again.",
      );
    }
    throw fail(
      "run_lock_stale",
      `refusing: ${lockPath} is a STALE conversion run lock, left by ${holderPid ? `pid ${holderPid}` : "a lock with no readable pid"},`
      + ` which is not running. Check that no conversion is running, then remove that file yourself (${lockPath})`
      + " and run this again.",
    );
  }
  try {
    const at = now();
    writeSync(fd, `${JSON.stringify({ v: 1, pid, at: (at instanceof Date ? at : new Date(at)).toISOString() })}\n`);
    fsyncSync(fd);
  } catch (failure) {
    try { closeSync(fd); } catch { /* closed */ }
    try { unlinkSync(lockPath); } catch { /* already gone */ }
    throw fail(
      "run_lock_failed",
      `refusing: the conversion run lock ${lockPath} could not be written`
      + ` (${failure?.code || failure?.message || "unknown error"}).`,
    );
  }
  try { closeSync(fd); } catch { /* closed */ }
  return { path: lockPath, pid };
}

/**
 * Give the run lock back: remove it, but ONLY when it still names this run's pid. A lock that somebody else
 * wrote over is left exactly where it is, so releasing one run never frees another's.
 *
 * @param {{path: string, pid: number}|null} lock
 * @returns {boolean} whether the file was removed
 */
export function releaseRunLock(lock) {
  if (!lock || typeof lock.path !== "string") return false;
  const holder = lockHolderOf(lock.path);
  if (holder && holder.pid !== lock.pid) return false;
  try {
    unlinkSync(lock.path);
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------------------------- the apply */

/** Is this study's project one a report can name at all? */
function convertibleProject(study) {
  return Number.isInteger(study.projectId) && study.projectId > 0;
}

/** `SELECT id FROM reports WHERE id = ?`, read-only. */
async function reportExists(db, reportId) {
  const { rows } = await db.execute({ sql: "SELECT id FROM reports WHERE id = ?", args: [reportId] });
  return rows.length > 0;
}

/** A title a report can carry: the study's own, trimmed, or a placeholder naming the study's id. */
function titleOf(study) {
  const own = typeof study.title === "string" ? study.title.trim() : "";
  return (own || `Case study ${study.id}`).slice(0, TITLE_MAX);
}

/** One part's title: the part's own title (built by the plan), or the study's title with the part appended. */
function titleOfPart(study, part) {
  const own = typeof part.title === "string" ? part.title.trim() : "";
  return (own || `${titleOf(study)} (Part ${part.part})`).slice(0, TITLE_MAX);
}

/** How a ledger entry is named in a message: `study 1`, or `study 1 part 2` for a split study's part. */
function ledgerUnitName(entry) {
  return `study ${entry.studyId}${entry.part == null ? "" : ` part ${entry.part}`}`;
}

/**
 * The ledger entries that record a study's PARTS (`"<id>#<n>"`), in part order. They are what the conversion
 * really wrote for a study it split, so a study that is unsplit TODAY must not be written as one whole
 * dashboard beside them.
 */
function recordedPartsOf(studies, studyId) {
  const parts = [];
  for (const [key, entry] of studies) {
    const parsed = parseLedgerKey(key);
    if (!parsed || parsed.part == null || parsed.studyId !== studyId) continue;
    parts.push(entry);
  }
  return parts.sort((left, right) => left.part - right.part);
}

/**
 * The whole apply. See this module's header for the order and the reason for each step.
 *
 * @param {{database: string, boundarySet?: string, home?: string, planDigest?: string, out?: Function,
 *   err?: Function, hooks?: {beforeFirstWrite?: Function, afterStudy?: Function}, now?: Function}} input
 *   `home` defaults to `CROW_HOME`; `planDigest` is the plan the owner reviewed (`--plan-digest`) and the run
 *   refuses unless its own live plan hashes to it; `now` answers a Date (the backup's stamp and the ledger's
 *   timestamps)
 * @returns {Promise<{exitCode: number, plan: object|null, backupPath?: string, ledgerPath?: string}>}
 */
export async function applyLiveConversion({
  database, boundarySet = "", home = process.env.CROW_HOME, planDigest: expectedPlanDigest = "",
  out = () => {}, err = () => {}, hooks = {}, now = () => new Date(),
} = {}) {
  const line = (text) => out(`${text}\n`);
  const problem = (text) => err(`${text}\n`);
  const refusal = (text) => {
    problem(text);
    problem("Nothing was written.");
    return { exitCode: 1, plan: null };
  };
  const stamp = () => {
    const at = now();
    return (at instanceof Date ? at : new Date(at)).toISOString();
  };

  // 1. The target: this instance's own crow.db, and nothing else.
  let target;
  try {
    target = liveTargetOf(home);
  } catch (failure) {
    return refusal(failure.message);
  }

  // 3 (before 2 on purpose): the owner seal must be possible at all before this process opens anything for
  // writing. This is the approvals deps' own seed path, resolved once and reused for every save.
  const deps = buildApprovalsDeps();
  let seed;
  try {
    seed = await approvalInternals.seedOf(approvalInternals.resolveDeps(deps));
  } catch {
    seed = null;
  }
  if (!seed) {
    return refusal(
      `this instance's keychain key (${join(target.home, "secrets", "keychain.key")}) cannot be read, so an`
      + " owner seal cannot be made and every dashboard would be saved unsealed. Restore the keychain key,"
      + " then run this again.",
    );
  }

  const ledgerPath = conversionLedgerPathOf(target.home);
  // ONE RUN AT A TIME, for the WHOLE run: taken before the live database is opened (opening it can flip its
  // journal mode) and released when the run ends. A second run refuses here — before the backup and before
  // any write — and a lock left by a dead pid is reported, never taken over.
  let runLock;
  try {
    runLock = acquireRunLock(runLockPathOf(target.home), { now });
  } catch (failure) {
    return refusal(failure.message);
  }

  // 2. The one client, and the old rows read from the live database with SELECTs only.
  let db;
  try {
    db = createDbClient(target.path);
  } catch (failure) {
    releaseRunLock(runLock);
    return refusal(`could not open ${target.path} (${failure?.code || failure?.message || "open_failed"}).`);
  }
  try {
    let plan;
    // 3. Chart columns come from the LIVE project's own dataset (read only, column names only), and the
    // handles are closed before the first write.
    const liveColumns = liveColumnsReader(target.home, database);
    try {
      const studies = await readCaseStudiesLive(db);
      plan = buildPlan(studies, {
        database,
        mode: "apply",
        dbPath: "",
        boundarySet,
        columnsForOf: (study) => (sql) => liveColumns.columnsFor(study.projectId, sql),
      });
      // The plan's own display field: the live database it was read from (buildPlan's `dbPath` is the DRY
      // RUN's guarded copy path, which must never be this file).
      plan.dbPath = target.path;
    } catch (failure) {
      return refusal(`could not read the live database: ${failure?.message || failure?.code || "read_failed"}.`);
    } finally {
      liveColumns.close();
    }

    // 5. THE PLAN MUST BE THE ONE THE OWNER REVIEWED. The digest covers the studies, their titles and their
    // ordered blocks (and a split study's parts: which sections land in which dashboard, and each part's
    // title) — the recipe that would be saved — so anything that moved between the dry run and this run is a
    // refusal, with both digests printed, nothing written and no backup.
    if (!expectedPlanDigest) {
      return refusal(
        "apply needs --plan-digest: the 'Plan digest: ...' line printed by the run that built the plan."
        + " Refusing to write a plan nobody reviewed.",
      );
    }
    if (expectedPlanDigest !== plan.digest) {
      problem(`refusing: --plan-digest ${expectedPlanDigest} is not the digest of the plan this run built.`);
      problem(`This run's plan digest: ${plan.digest}`);
      problem("Nothing was written. Re-run the dry run on a copy of this database and review the plan it"
        + " prints, then apply with ITS digest.");
      return { exitCode: 1, plan };
    }

    // 9 (the read half): the ledger decides what is already done, and refuses the run when it is unusable.
    let ledger;
    try {
      ledger = readConversionLedger(ledgerPath);
    } catch (failure) {
      problem(failure.message);
      return { exitCode: 1, plan };
    }
    for (const entry of ledger.studies.values()) {
      let found = false;
      try {
        found = await reportExists(db, entry.reportId);
      } catch (failure) {
        return refusal(`could not read the reports table: ${failure?.message || failure?.code || "read_failed"}.`);
      }
      if (found) continue;
      problem(
        `${ledgerUnitName(entry)} is in the conversion ledger as dashboard ${entry.reportId}, but that dashboard`
        + ` no longer exists. Refusing, so nothing is recreated behind your back: review ${ledgerPath} by hand`
        + " (a unit you remove from it is converted again on the next run).",
      );
      problem("Nothing was written.");
      return { exitCode: 1, plan };
    }

    // The ledger decides what is already done, in BOTH directions. An unsplit study keeps the key it has always
    // had (`"<id>"`), and a split study's parts each have their own (`"<id>#<n>"`), so a recorded part is
    // skipped and only the parts the ledger does not carry are created.
    //   - A study recorded under its PLAIN key is done WHOLE, even if it would be split today: the ledger is
    //     never rewritten over somebody's existing dashboard.
    //   - A study recorded only as its PARTS is done AS PARTS, even if today's plan does NOT split it (the
    //     study shrank back under the limit): it is skipped, naming the dashboards the ledger records, and is
    //     never converted again as one whole dashboard beside them. A study recorded as parts that IS still
    //     split today keeps the per-part resume above, unchanged.
    for (const study of plan.studies) {
      const entry = ledger.studies.get(ledgerKeyOf(study.id));
      if (entry) {
        study.apply = { skipped: true, reportId: entry.reportId, rev: entry.rev };
        continue;
      }
      if (Array.isArray(study.parts)) continue;
      const parts = recordedPartsOf(ledger.studies, study.id);
      if (parts.length) study.apply = { skipped: true, parts };
    }
    const pending = plan.studies.filter((study) => study.apply?.skipped !== true);

    // A study that CANNOT be split — one section alone over the limit, or a block whose settings name a block
    // id that landed in another part — can never be saved as dashboards the owner would get. It is judged
    // BEFORE the backup and before the first write, for the WHOLE run, so a run that would stop half way
    // (leaving empty drafts behind) does not start at all.
    const cannotSplit = pending.filter((study) => splitProblemsOf(study).length);
    if (cannotSplit.length) {
      for (const study of cannotSplit) {
        for (const entry of splitProblemsOf(study)) {
          problem(`study ${study.id} "${titleOf(study)}": ${splitProblemText(entry)}, so it cannot be split into dashboards`);
        }
      }
      problem("Nothing was written.");
      return { exitCode: 1, plan };
    }

    // The UNIT of work is one study, or one part of a split study: its own draft, its own recipe, its own entry.
    const units = [];
    for (const study of pending) {
      if (!Array.isArray(study.parts)) {
        units.push({ study, part: null });
        continue;
      }
      for (const part of study.parts) {
        const recorded = ledger.studies.get(ledgerKeyOf(study.id, part.part));
        if (recorded) part.apply = { skipped: true, reportId: recorded.reportId, rev: recorded.rev };
        else units.push({ study, part });
      }
    }

    // The store's OWN recipe validation, on the units this run would really write: a recipe `saveRecipe` would
    // refuse is not written, and the run refuses before the backup.
    const invalid = recipeRefusals({ studies: pending });
    if (invalid.length) {
      for (const entry of invalid) {
        problem(`study ${entry.study}${entry.part ? ` part ${entry.part}` : ""}: the recipe would be refused`
          + ` (${entry.errors.join(", ")})`);
      }
      problem("Nothing was written.");
      return { exitCode: 1, plan };
    }

    // 6. The backup, before the first write. A run with nothing to write takes none.
    let backupPath = "";
    if (units.some((unit) => convertibleProject(unit.study))) {
      try {
        backupPath = await backupLiveDb(db, target.home, { now: now() });
      } catch (failure) {
        return refusal(failure.message || "the backup could not be taken");
      }
      line(`Backup of the live database: ${backupPath}`);
    }

    // 7. The plan, printed in full before anything is written.
    out(formatReport(plan));

    // 8 and 9: the writes and the ledger, unit by unit (a part is recorded right after its own save).
    let exitCode = 0;
    const applied = [];
    let targetChecked = false;
    try {
      for (const [index, unit] of units.entries()) {
        const { study, part } = unit;
        const where = `study ${study.id}${part ? ` part ${part.part}` : ""}`;
        const record = (value) => {
          if (part) part.apply = value;
          else study.apply = value;
        };
        if (!convertibleProject(study)) {
          record({ error: "missing_project" });
          problem(`${where}: no project, so it cannot become a dashboard (skipped).`);
          exitCode = 1;
          continue;
        }
        if (!targetChecked) {
          if (typeof hooks.beforeFirstWrite === "function") hooks.beforeFirstWrite();
          // IMMEDIATELY before the first INSERT: the file this run is about to write must still be the file
          // it planned against. A target that moved (a swapped file, a symlink planted over it) refuses here,
          // with nothing written.
          if (!targetMatches(target)) {
            problem(
              `refusing: ${target.path} changed while the plan was being built (it is no longer the same file`
              + " this run took its backup from). Nothing was written.",
            );
            return { exitCode: 1, plan, backupPath, ledgerPath };
          }
          targetChecked = true;
        }

        const title = part ? titleOfPart(study, part) : titleOf(study);
        let created = null;
        let saved = null;
        // BEFORE a dashboard exists, a failure is a unit-level answer: nothing was left behind, so it is
        // reported and the next unit still runs.
        try {
          const report = await createReport(db, {
            projectId: study.projectId,
            owner: OWNER_LABEL,
            botId: null,
            title,
            deliveryMode: DASHBOARD_DELIVERY_MODE,
          });
          created = report.id;
        } catch (failure) {
          const code = typeof failure?.code === "string" ? failure.code : "apply_failed";
          record({ error: code });
          problem(`${where}: ${code}${failure?.message ? ` (${failure.message})` : ""}`);
          exitCode = 1;
          continue;
        }

        // FROM HERE THE DRAFT EXISTS. Anything that fails now leaves that dashboard behind as an empty draft
        // with no ledger entry, so the run STOPS (the unsealed branch below does the same): one line names the
        // unit and the draft to delete, and no further unit is started behind it.
        try {
          saved = await ownerSaveRecipe(db, deps, {
            reportId: created,
            recipe: recipeOf(part ?? study),
            actor: { kind: "owner" },
          });
          if (saved.authorSealed !== true) {
            problem(
              `dashboard ${created} for ${where} was saved WITHOUT the owner's seal (the keychain key`
              + " could not be used). Stopping here: review that draft, then run this again.",
            );
            return { exitCode: 1, plan, backupPath, ledgerPath };
          }
        } catch (failure) {
          const code = typeof failure?.code === "string" ? failure.code : "apply_failed";
          record({ error: code });
          problem(
            `draft ${created} for ${where} was created but its recipe was not saved; delete that`
            + ` draft from the dashboard, then re-run (${code}${failure?.message ? `: ${failure.message}` : ""}).`,
          );
          return { exitCode: 1, plan, backupPath, ledgerPath };
        }

        const entry = {
          studyId: study.id,
          ...(part ? { part: part.part } : {}),
          reportId: created,
          rev: Number(saved.rev),
          convertedAt: stamp(),
        };
        try {
          recordConversion(ledgerPath, entry);
        } catch (failure) {
          problem(
            `dashboard ${created} for ${where} was written, but the conversion ledger could not record`
            + ` it (${failure?.message || failure?.code || "ledger_failed"}). Stopping here; the next run starts`
            + ` from the ledger, so add this entry by hand (${ledgerPath}) before running again.`,
          );
          return { exitCode: 1, plan, backupPath, ledgerPath };
        }
        record({ reportId: created, rev: entry.rev, deliveryMode: DASHBOARD_DELIVERY_MODE });
        applied.push({ studyId: study.id, part: part ? part.part : null, title, ...entry });
        line(`${where} "${title}": dashboard ${created}, revision ${entry.rev}`);
        if (typeof hooks.afterStudy === "function") {
          hooks.afterStudy({
            studyId: study.id, part: part ? part.part : null, reportId: created, rev: entry.rev, index,
          });
        }
      }
    } catch (failure) {
      problem(`stopped: ${failure?.message || failure?.code || "apply_failed"}`);
      return { exitCode: 1, plan, backupPath, ledgerPath };
    }

    // The summary: what this run wrote, what the ledger already had, and what could not be converted.
    line("");
    if (applied.length) {
      line(applied.some((entry) => entry.part != null)
        ? `Created ${applied.length} draft ${applied.length === 1 ? "dashboard" : "dashboards"}.`
        : `Converted ${applied.length} case ${applied.length === 1 ? "study" : "studies"} into draft dashboards.`);
    }
    for (const study of plan.studies) {
      const record = study.apply || {};
      if (record.skipped && Array.isArray(record.parts)) {
        const reportIds = record.parts.map((part) => part.reportId).join(", ");
        line(
          `study ${study.id} "${titleOf(study)}": already converted as ${record.parts.length} parts (${reportIds});`
          + " not converted again as one dashboard",
        );
      } else if (record.skipped) {
        line(`study ${study.id} "${titleOf(study)}": already converted, dashboard ${record.reportId} (revision ${record.rev})`);
      } else if (record.error) {
        line(`study ${study.id} "${titleOf(study)}": NOT converted (${record.error})`);
      }
      if (!Array.isArray(study.parts)) continue;
      for (const part of study.parts) {
        const partRecord = part.apply || {};
        const where = `study ${study.id} part ${part.part} "${part.title}"`;
        if (partRecord.skipped) {
          line(`${where}: already converted, dashboard ${partRecord.reportId} (revision ${partRecord.rev})`);
        } else if (partRecord.error) {
          line(`${where}: NOT converted (${partRecord.error})`);
        }
      }
    }
    if (backupPath) line(`Backup: ${backupPath}`);
    line(`Ledger: ${ledgerPath}`);
    if (exitCode !== 0) line("Some studies could not be converted; the ones that were are recorded in the ledger.");
    return { exitCode, plan, backupPath, ledgerPath };
  } finally {
    try { db.close(); } catch { /* already closed */ }
    releaseRunLock(runLock);
  }
}

export default applyLiveConversion;