#!/usr/bin/env node
/**
 * Scripted crow.db corruption recovery.
 *
 * Productizes the hand-built 2026-07-02 manual recovery (job fef5d308) into a
 * single, gated, one-command tool: `npm run recover-db`.
 *
 * What it does (OFFLINE only — never against a live gateway):
 *   0. TARGET + CONSENT — the resolved DB path AND the source that decided it
 *      (--db, CROW_DB_PATH, CROW_DATA_DIR, CROW_HOME or the built-in default)
 *      are printed before anything else. With no --db, a NON-dry-run REFUSES
 *      unless --yes is given: the default target is this instance's database and
 *      a recovery must never install itself over one the operator did not mean.
 *      --dry-run and an explicit --db never need --yes.
 *   1. LIVENESS GATE — refuses to run unless the DB file (and its -wal/-shm
 *      sidecars) have NO open handles (lsof/fuser). pi-bots bot_jobs IPC, the
 *      WAL keeper, and other same-host instances all open crow.db, so a TCP
 *      port check is NOT sufficient (review C3). Override with --force.
 *      The gate FAILS CLOSED: a checker counts only when it actually RAN and
 *      exited 0 or 1 ("found something" / "found nothing"); a missing binary,
 *      a spawn error, a signal or any other exit status (2 = usage/permission
 *      error) means that tool did NOT check, so the next one is tried. When
 *      neither checked, nothing proves the DB is stopped, so the run refuses
 *      (neither "ran and found nothing" nor "could not check" may print "no
 *      open handles"). --force logs that the check was skipped.
 *   2. BACKUP — copies the corrupt db (+ -wal/-shm) to <db>.CORRUPT-<ts>.
 *   3. FRESH SCHEMA — builds an empty, current schema into a temp file by
 *      running the in-repo `scripts/init-db.js` with CROW_DB_PATH=<temp>.
 *   4. SALVAGE — ATTACHes the corrupt backup and INSERT-OR-REPLACE-copies every
 *      readable base table (shared columns only, to survive schema drift).
 *        - crow_instances is COPIED when its per-table SELECT succeeds (it is
 *          the peer-auth trust anchor — dropping it blacks out federation until
 *          every peer re-enrolls, review C4). It is SKIPPED only if the SELECT
 *          throws malformed.
 *        - cross_host_calls (expendable audit) and mcp_sessions (ephemeral) are
 *          always skipped.
 *   5. FTS REBUILD — `INSERT INTO fts(fts) VALUES('rebuild')` for each FTS
 *      virtual table.
 *   6. TOKEN RE-INJECT — re-writes sha256(CROW_LOCAL_MCP_TOKEN) so headless MCP
 *      clients keep working, and validates it.
 *   7. TWO SWAP GATES — (a) PRAGMA integrity_check MUST be 'ok'; (b) per-table
 *      row-count completeness (every readable source table's count must equal
 *      the copied count). Any shortfall → LOUD diff + ABORT, no swap.
 *   8. SWAP — MOVES the old -wal/-shm aside (<db>-wal.pre-swap-<ts>, …) BEFORE
 *      renaming the rebuilt file over <db> (a -wal left beside the destination
 *      would be replayed against the fresh file). A sidecar that cannot be moved
 *      aside aborts BEFORE the rename — never swallowed — leaving the original
 *      DB in place; a failed swap also removes this run's temp artifacts. Then
 *      prints the full runbook, every row count, and (if crow_instances had to
 *      be skipped) a LOUD re-enroll warning.
 *
 * Flags:
 *   --db <path>   DB to recover (default: THIS instance's crow.db, exactly as the gateway
 *                 resolves it — CROW_DB_PATH, else CROW_DATA_DIR, else <CROW_HOME>/data —
 *                 via servers/db.js resolveDbPath(); never another instance's ~/.crow)
 *   --yes         confirm the DEFAULT target. Required for a non-dry-run that has no --db;
 *                 a --dry-run or an explicit --db never needs it.
 *   --force       bypass the liveness gate (you asserted the gateway is stopped)
 *   --dry-run     do everything EXCEPT the swap; leaves the rebuilt temp file
 *                 in place for inspection and never touches the original.
 *
 * See docs/developers/db-recovery.md.
 */

import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import {
  existsSync, copyFileSync, renameSync, rmSync, readFileSync, mkdtempSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { db: null, force: false, dryRun: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") out.db = argv[++i];
    else if (a === "--force") out.force = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--yes") out.yes = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log("Usage: node scripts/recover-crow-db.mjs [--db <path>] [--yes] [--force] [--dry-run]");
  process.exit(0);
}

// The default is THIS instance's database, resolved the way the gateway resolves it. A co-hosted instance
// (its own CROW_HOME) must never default to the main instance's ~/.crow/data/crow.db.
const { resolveDbPath } = await import("../servers/db.js");
const {
  resolveCrowHome, isDefaultCrowHome, resolveInstanceDataDir,
} = await import("../servers/shared/crow-home.js");
const DB = resolve(args.db || resolveDbPath());
// A CLI script may use new Date() directly (per Task 3 note).
const TS = new Date().toISOString().replace(/[:.]/g, "-");

/**
 * WHICH SOURCE decided the target, mirroring servers/db.js resolveDbPath():
 * `--db`, else CROW_DB_PATH, else CROW_DATA_DIR/crow.db, else (a non-default
 * CROW_HOME) <CROW_HOME>/data/crow.db, else ~/.crow/data/crow.db when that dir
 * exists, else this checkout's ./data/crow.db. The mirror is checked against the
 * path servers/db.js actually produced — if the two ever disagree the answer
 * falls back to naming the env vars that are set, never a guess.
 */
function describeDbSource() {
  if (args.db) return "the --db argument";
  const env = process.env;
  const set = ["CROW_DB_PATH", "CROW_DATA_DIR", "CROW_HOME"].filter((k) => env[k]);
  let source;
  let same;
  if (env.CROW_DB_PATH) {
    source = "CROW_DB_PATH";
    same = resolve(env.CROW_DB_PATH) === DB;
  } else if (env.CROW_DATA_DIR) {
    source = "CROW_DATA_DIR";
    same = resolve(env.CROW_DATA_DIR, "crow.db") === DB;
  } else if (!isDefaultCrowHome(env)) {
    source = "CROW_HOME (a non-default instance: <CROW_HOME>/data/crow.db)";
    same = resolve(resolveInstanceDataDir(env), "crow.db") === DB;
  } else {
    const home = env.HOME || env.USERPROFILE || "";
    if (home && existsSync(resolve(home, ".crow", "data"))) {
      source = "the built-in default (~/.crow/data/crow.db)";
      same = resolve(home, ".crow", "data", "crow.db") === DB;
    } else {
      source = "the built-in default (this checkout's ./data/crow.db)";
      same = resolve(REPO_ROOT, "data", "crow.db") === DB;
    }
  }
  if (same) return source;
  return `servers/db.js from ${set.length ? set.join(", ") : "its built-in default"}`;
}

function log(...a) { console.log(...a); }
function bail(msg, code = 1) {
  console.error("\n❌ ABORT:", msg);
  process.exit(code);
}

// ---------------------------------------------------------------------------
// 0a. TARGET + CONSENT — printed before anything else, so a recovery can never
// run against (or install itself over) a database the operator did not mean. A
// NON-dry-run with no explicit --db is the dangerous shape: the target is then
// this instance's own database, chosen silently. Require --yes for it.
// ---------------------------------------------------------------------------
const dbSource = describeDbSource();
log("=== crow.db recovery ===");
log("db:      ", DB);
log("source:  ", dbSource);
log("mode:    ", args.dryRun ? "DRY-RUN (no swap)" : "LIVE (will swap on pass)");
log("force:   ", args.force);
log("");

if (!args.db && !args.dryRun && !args.yes) {
  bail(
    `No --db was given, so this recovery would install itself over ${DB} (decided by ${dbSource}) — ` +
    `re-run with --yes to confirm that is the database you mean, or pass --db <path>. Nothing was changed.`,
  );
}

if (!existsSync(DB)) bail(`DB not found: ${DB}`);

// ---------------------------------------------------------------------------
// 0b. TOKEN SOURCE — decided BEFORE anything is touched. The checkout's .env belongs to
// the instance that runs from the checkout with the DEFAULT CROW_HOME; a co-hosted instance
// (its own CROW_HOME) shares that file, so taking the token from it would write the main
// instance's token into this instance's database. Order: the environment, then
// <CROW_HOME>/.env, then (default CROW_HOME only) the checkout .env. Values are never printed.
// ---------------------------------------------------------------------------
function envFileValue(path, key) {
  if (!path || !existsSync(path)) return null;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*(.*)\\s*$`).exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, "").trim() || null;
  }
  return null;
}
// CROW_RECOVER_CHECKOUT_ENV is a test seam only (tests/recover-crow-db.test.js); production reads <repo>/.env.
const CHECKOUT_ENV = process.env.CROW_RECOVER_CHECKOUT_ENV || join(REPO_ROOT, ".env");
let token = null;
let tokenSource = null;
if (process.env.CROW_LOCAL_MCP_TOKEN) {
  token = process.env.CROW_LOCAL_MCP_TOKEN; tokenSource = "the environment";
} else {
  const ownEnv = join(resolveCrowHome(process.env), ".env");
  const own = envFileValue(ownEnv, "CROW_LOCAL_MCP_TOKEN");
  if (own) {
    token = own; tokenSource = `${ownEnv} (CROW_HOME)`;
  } else if (envFileValue(CHECKOUT_ENV, "CROW_LOCAL_MCP_TOKEN")) {
    if (!isDefaultCrowHome(process.env)) {
      bail(
        `CROW_HOME is ${resolveCrowHome(process.env)} (not the default), and the only CROW_LOCAL_MCP_TOKEN ` +
        `found is in the shared checkout .env (${CHECKOUT_ENV}), which belongs to the default instance. ` +
        `Writing it here would give this instance the other instance's token. Set CROW_LOCAL_MCP_TOKEN to THIS ` +
        `instance's token (in the environment, or in ${ownEnv}) and re-run. Nothing was changed.`,
      );
    }
    token = envFileValue(CHECKOUT_ENV, "CROW_LOCAL_MCP_TOKEN"); tokenSource = `the checkout .env (${CHECKOUT_ENV})`;
  }
}

// ---------------------------------------------------------------------------
// 0c. SIDECAR SANITY — a -wal/-shm is always a plain file. Anything else under
// that name is not something SQLite wrote: it cannot be copied into the backup,
// cannot be moved aside before the swap, and renaming the rebuilt DB over <db>
// under an unclassifiable sidecar is exactly the state that corrupts a WAL db.
// Refuse before anything is touched.
// ---------------------------------------------------------------------------
for (const ext of ["-wal", "-shm"]) {
  const p = `${DB}${ext}`;
  if (!existsSync(p)) continue;
  const st = statSync(p);
  if (!st.isFile()) {
    bail(
      `${p} is not a regular file (${st.isDirectory() ? "a directory" : "a special file"}), so it cannot be ` +
      `backed up or moved aside before the swap. A SQLite sidecar is always a plain file — move it out of the ` +
      `way by hand and re-run. Nothing was changed.`,
    );
  }
}

// ---------------------------------------------------------------------------
// 1. LIVENESS GATE — no open handles on db / -wal / -shm (review C3). FAILS
// CLOSED: "neither tool could run" is NOT "no handles".
// ---------------------------------------------------------------------------

// A run is a CHECK only when the tool actually executed and exited with its own
// "some holder" (0) / "no holder" (1) code. A spawn error (ENOENT), a signal, or
// any other status (lsof's 2 = usage/permission error, e.g. it cannot see another
// user's files) proves NOTHING about this file, so it must not read as "checked".
function checkerRan(r) {
  return !r.error && !r.signal && (r.status === 0 || r.status === 1);
}

function openHandles(path) {
  // Prefer lsof; fall back to fuser. `tool` names the checker that actually RAN
  // (null when neither could be executed); `holders` are "pid command" strings.
  const lsof = spawnSync("lsof", ["-t", "-w", "--", path], { encoding: "utf8" });
  if (checkerRan(lsof)) {
    const out = (lsof.stdout || "").trim();
    const holders = lsof.status === 0 && out
      ? out.split(/\s+/).filter(Boolean).map((pid) => {
        const cmd = spawnSync("ps", ["-p", pid, "-o", "comm="], { encoding: "utf8" });
        return `pid ${pid} (${(cmd.stdout || "").trim() || "?"})`;
      })
      : [];
    return { tool: "lsof", holders };
  }
  // lsof did not check (missing, killed, or a status other than 0/1) → try fuser.
  const fuser = spawnSync("fuser", [path], { encoding: "utf8" });
  if (checkerRan(fuser)) {
    const out = `${fuser.stdout || ""} ${fuser.stderr || ""}`.trim();
    return { tool: "fuser", holders: fuser.status === 0 && out ? [`(fuser) ${out}`] : [] };
  }
  return { tool: null, holders: [] };
}

const targets = [DB, `${DB}-wal`, `${DB}-shm`].filter(existsSync);
const holders = [];
const unchecked = [];
for (const t of targets) {
  const { tool, holders: h } = openHandles(t);
  if (tool) for (const x of h) holders.push(`${t}: ${x}`);
  else unchecked.push(t);
}
if (holders.length) {
  log("⚠️  Open handles detected on the DB file(s):");
  for (const h of holders) log("   -", h);
  if (args.dryRun) {
    log("   (dry-run: continuing anyway — no swap will occur)");
  } else if (!args.force) {
    bail(
      "The DB is in use. Stop the gateway AND any pi-bots / same-host instances " +
      "first, or re-run with --force if you are certain nothing is writing.",
    );
  } else {
    log("   (--force: proceeding despite open handles — you asserted this is safe)");
  }
}
if (unchecked.length) {
  // Neither lsof nor fuser could be executed, so nothing proved these files are closed. A
  // recovery that "checked" nothing must never read as a clean gate.
  log("⚠️  The open-handle check could not run — neither lsof nor fuser could be executed for:");
  for (const t of unchecked) log("   -", t);
  if (args.dryRun) {
    log("   (dry-run: continuing anyway — no swap will occur)");
  } else if (!args.force) {
    bail(
      "The open-handle check could not run, so nothing proves the DB is closed. Install lsof (or psmisc, " +
      "which ships fuser) and re-run, or pass --force once the gateway and the bots are stopped.",
    );
  } else {
    log("   (--force: open-handle check SKIPPED — you asserted the gateway and bots are stopped)");
  }
}
if (!holders.length && !unchecked.length) {
  log("Liveness gate: no open handles ✓");
}

// ---------------------------------------------------------------------------
// 2. BACKUP the corrupt db (+ sidecars) to <db>.CORRUPT-<ts>
// ---------------------------------------------------------------------------
const BACKUP = `${DB}.CORRUPT-${TS}`;
copyFileSync(DB, BACKUP);
for (const ext of ["-wal", "-shm"]) {
  if (existsSync(`${DB}${ext}`)) copyFileSync(`${DB}${ext}`, `${BACKUP}${ext}`);
}
log("Backed up corrupt DB →", BACKUP);

// ---------------------------------------------------------------------------
// 3. FRESH SCHEMA into a temp file via the in-repo init-db
// ---------------------------------------------------------------------------
const workDir = mkdtempSync(join(tmpdir(), "crow-recover-"));
const TEMP = join(workDir, "crow.db");
log("Building fresh schema →", TEMP);
const init = spawnSync("node", ["scripts/init-db.js"], {
  cwd: REPO_ROOT,
  env: { ...process.env, CROW_DB_PATH: TEMP },
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (init.status !== 0) {
  bail(`init-db.js failed (exit ${init.status}):\n${init.stderr || init.stdout}`);
}
if (!existsSync(TEMP)) bail("init-db.js did not produce the temp DB file.");

// ---------------------------------------------------------------------------
// 3b. BUNDLE-TABLE GAP — init-db.js / SCHEMA_GENERATION does create
// sync_state, but sync_outbox is module-owned DDL that only ever runs
// lazily via ensureSyncTables() (servers/shared/sync-stamp.js) — a
// fresh-schema build via init-db.js alone never creates sync_outbox.
// ensureSyncTables() is idempotent for both tables (CREATE TABLE IF NOT
// EXISTS), so calling it here is safe even though sync_state already
// exists. Without this step sync_outbox would be absent from TEMP's
// sqlite_master, so the per-table copy loop below (driven off
// main.sqlite_master) would silently never even consider it — dropping
// any queued-but-undelivered sync_outbox rows on a recovery (stdio-sync-
// outbox spec, "Observability": "the known recover-db bundle-table gap
// otherwise silently drops queued rows on a .dump rebuild"). Creating it
// here (empty) puts it in the known-table set the loop already walks, so
// the normal readable-copy / completeness-gate path covers it too.
//
// F1's sealed columns are covered by the same path with no change here: ensureSyncTables creates
// them on TEMP (and ALTers them in on an older target), the copy loop takes the SHARED columns of
// old and new, so entry_uuid / author / outbox_mac / outbox_generation / refused_at / refusal come
// across whenever the backup carries them — and a pre-F1 backup simply has none, which reads as
// unsealed rows (held for owner review), never as lost ones.
// ---------------------------------------------------------------------------
{
  const { createDbClient } = await import("../servers/db.js");
  const { ensureSyncTables } = await import("../servers/shared/sync-stamp.js");
  const bundleDb = createDbClient(TEMP);
  await ensureSyncTables(bundleDb);
  bundleDb.close();
}

// ---------------------------------------------------------------------------
// 4-5. SALVAGE readable base tables + rebuild FTS
// ---------------------------------------------------------------------------
// Federation audit (corrupt-prone, expendable) + ephemeral session state.
const ALWAYS_SKIP = new Set(["cross_host_calls", "mcp_sessions"]);

function isFtsShadow(name) {
  return /_fts(_data|_idx|_config|_docsize|_content)?$/.test(name);
}
function isVirtual(sql) { return /VIRTUAL\s+TABLE/i.test(sql || ""); }
function isMalformed(msg) {
  return /malformed|not a database|disk image|disk I\/O|SQLITE_IOERR/i.test(msg || "");
}

const db = new Database(TEMP);
db.exec("PRAGMA foreign_keys=OFF;");
// ATTACH the *backup* copy as the read source so the original is untouched
// until the atomic swap.
db.prepare("ATTACH ? AS old").run(BACKUP);

const targetTables = db.prepare(`
  SELECT name, sql FROM main.sqlite_master
  WHERE type='table' AND name NOT LIKE 'sqlite_%'
`).all();

const oldTables = new Set(
  db.prepare("SELECT name FROM old.sqlite_master WHERE type='table'").all().map((r) => r.name),
);

// report rows: [name, status, srcCount, copiedCount]
const report = [];
let crowInstancesSkipped = false;
// completeness pairs to verify AFTER writes settle: {name, srcCount}
const completeness = [];

for (const { name, sql } of targetTables) {
  if (isVirtual(sql) || isFtsShadow(name)) { report.push([name, "skip(fts)", 0, 0]); continue; }
  if (ALWAYS_SKIP.has(name)) { report.push([name, "skip(audit/ephemeral)", 0, 0]); continue; }
  if (!oldTables.has(name)) { report.push([name, "not-in-old", 0, 0]); continue; }

  // Per-table readability probe (also the crow_instances gate, review C4).
  let srcCount = null;
  try {
    srcCount = db.prepare(`SELECT count(*) c FROM old."${name}"`).get().c;
  } catch (e) {
    if (name === "crow_instances") crowInstancesSkipped = true;
    report.push([name, "UNREADABLE:" + e.message.slice(0, 40), 0, 0]);
    continue;
  }

  if (srcCount === 0) { report.push([name, "empty", 0, 0]); continue; }

  // Shared columns only (guard against schema drift between old and new).
  const newCols = db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all().map((r) => r.name);
  const oldCols = new Set(
    db.prepare(`SELECT name FROM pragma_table_info('${name}', 'old')`).all().map((r) => r.name),
  );
  const shared = newCols.filter((c) => oldCols.has(c));
  const collist = shared.map((c) => `"${c}"`).join(",");
  try {
    const info = db.prepare(
      `INSERT OR REPLACE INTO main."${name}" (${collist}) SELECT ${collist} FROM old."${name}"`,
    ).run();
    report.push([name, "copied", srcCount, info.changes]);
    completeness.push({ name, srcCount });
  } catch (e) {
    // A copy failure on a READABLE table (srcCount>0) is fatal to completeness:
    // count(*) can traverse the b-tree while a full row read hits a corrupt
    // leaf/overflow page and throws (SQLITE_CORRUPT). integrity_check on the
    // fresh target would still be 'ok' (a table merely missing rows is
    // structurally valid), so we MUST register it as a shortfall so the swap
    // gate aborts. Recording {name, srcCount} makes the recount below diff
    // srcCount>0 vs the (0/partial) rows that actually landed.
    report.push([name, "COPY-FAIL:" + e.message.slice(0, 60), srcCount, 0]);
    completeness.push({ name, srcCount });
    if (name === "crow_instances" && isMalformed(e.message)) crowInstancesSkipped = true;
  }
}

// Rebuild every FTS virtual table from its (now-populated) content table.
const ftsVirtual = targetTables.filter((t) => isVirtual(t.sql)).map((t) => t.name);
for (const f of ftsVirtual) {
  try {
    db.prepare(`INSERT INTO main."${f}"("${f}") VALUES('rebuild')`).run();
    report.push([f, "fts-rebuilt", 0, 0]);
  } catch (e) {
    report.push([f, "FTS-REBUILD-FAIL:" + e.message.slice(0, 40), 0, 0]);
  }
}

db.prepare("DETACH old").run();
db.close();

// ---------------------------------------------------------------------------
// 6. TOKEN RE-INJECT — sha256(CROW_LOCAL_MCP_TOKEN) so MCP clients keep working
// ---------------------------------------------------------------------------
let tokenStatus = "no CROW_LOCAL_MCP_TOKEN found (skipped)";
if (token) {
  const { createDbClient } = await import("../servers/db.js");
  const { writeSetting } = await import("../servers/gateway/dashboard/settings/registry.js");
  const { LOCAL_TOKEN_KEYS, validateLocalToken } = await import("../servers/gateway/local-token.js");
  const { mintSettingsToken } = await import("../servers/gateway/token-settings.js");
  const tdb = createDbClient(TEMP);
  // The stored verifier is the family's KEYED MAC (`mintSettingsToken`), never a bare sha256:
  // an already-converted install refuses a legacy value, and on a box whose key was never
  // created this mints it exactly as the boot would.
  await writeSetting(tdb, LOCAL_TOKEN_KEYS.HASH_KEY, await mintSettingsToken(tdb, LOCAL_TOKEN_KEYS.HASH_KEY, token), { scope: "local" });
  await writeSetting(tdb, LOCAL_TOKEN_KEYS.CREATED_KEY, new Date().toISOString(), { scope: "local" });
  const ok = await validateLocalToken(tdb, token);
  tdb.close();
  if (!ok) bail("Re-injected MCP token failed validation — refusing to swap.");
  tokenStatus = `re-injected + validated ✓ (from ${tokenSource})`;
}

// ---------------------------------------------------------------------------
// 7. SWAP GATES — (a) integrity_check == ok ; (b) per-table completeness
// ---------------------------------------------------------------------------
// Fold the WAL into the main file (TRUNCATE leaves no frames behind), then try to switch the
// file to rollback-journal mode. Either result is safe to rename over the destination: after a
// full checkpoint a WAL-mode file with no -wal beside it holds every row. The outcome is checked
// and printed, never assumed.
const fin = new Database(TEMP);
let journalMode = "unknown";
try {
  const ck = fin.pragma("wal_checkpoint(TRUNCATE)")[0];
  if (ck && ck.busy) bail("could not fully checkpoint the rebuilt DB (another connection holds it) — refusing to swap.");
} catch (e) { bail(`checkpoint of the rebuilt DB failed: ${e.message}`); }
try { journalMode = fin.pragma("journal_mode = DELETE", { simple: true }); } catch (e) { journalMode = `unchanged (${e.message.slice(0, 60)})`; }

const integ = fin.prepare("PRAGMA integrity_check").get();
const integrityOk = integ && integ.integrity_check === "ok";

// Re-count the destination tables and diff against the recorded source counts.
const shortfalls = [];
for (const { name, srcCount } of completeness) {
  let got = 0;
  try { got = fin.prepare(`SELECT count(*) c FROM main."${name}"`).get().c; } catch { got = -1; }
  if (got !== srcCount) shortfalls.push(`${name}: source=${srcCount} rebuilt=${got}`);
}
fin.close();

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
log("");
log("TABLE".padEnd(34), "STATUS".padEnd(24), "SRC".padStart(6), "COPIED".padStart(7));
for (const [n, s, o, c] of report) {
  if (["empty", "not-in-old", "skip(fts)"].some((p) => s.startsWith(p))) continue;
  log(n.padEnd(34), String(s).padEnd(24), String(o).padStart(6), String(c).padStart(7));
}
const copyFails = report.filter((r) => /FAIL|UNREADABLE/.test(r[1]));
log("");
log("integrity_check:", JSON.stringify(integ));
log("copy failures:  ", copyFails.length, copyFails.map((f) => `${f[0]}(${f[1]})`).join(", ") || "(none)");
log("token:          ", tokenStatus);
log("journal mode:   ", journalMode);

// A COPY-FAIL on a table with readable rows (report src column > 0) is a hard
// abort even if — belt-and-suspenders — the recount somehow matched. Skipped
// tables (cross_host_calls/mcp_sessions) never reach the copy path so they
// can't trip this. report row shape: [name, status, srcCount, copiedCount].
const readableCopyFail = copyFails.some((r) => r[2] > 0);
const gatePass = integrityOk && shortfalls.length === 0 && !readableCopyFail;

if (!gatePass) {
  log("");
  if (!integrityOk) log("❌ integrity_check is NOT 'ok':", JSON.stringify(integ));
  if (shortfalls.length) {
    log("❌ row-count completeness FAILED — some source rows did not land:");
    for (const s of shortfalls) log("   -", s);
  }
  if (readableCopyFail) {
    log("❌ a READABLE source table failed to copy (partial corruption — rows countable but not readable):");
    for (const r of copyFails.filter((x) => x[2] > 0)) log(`   - ${r[0]} (src=${r[2]}): ${r[1]}`);
  }
  log("");
  log("Rebuilt (rejected) DB left for inspection at:", TEMP);
  log("The original is UNTOUCHED. Backup of the corrupt DB:", BACKUP);
  log("");
  log("What to do next (this tool never installs a database that loses rows it could count):");
  log("  1. Restore this instance's most recent good backup of crow.db, if you have one, and re-run");
  log("     this tool only if the restored copy is also damaged.");
  log("  2. Otherwise follow \"When it refuses to swap\" in docs/developers/db-recovery.md: decide");
  log("     whether losing the rows of the table(s) above is acceptable, then recover by hand.");
  bail("swap gates failed — NOT swapping.");
}

// ---------------------------------------------------------------------------
// 8. SWAP (or stop, for dry-run)
// ---------------------------------------------------------------------------
if (args.dryRun) {
  log("");
  log("✅ DRY-RUN PASSED — integrity ok + all row counts match.");
  log("   Rebuilt DB (NOT installed):", TEMP);
  log("   Original UNTOUCHED:        ", DB);
  log("   Corrupt backup:            ", BACKUP);
  log("   Re-run without --dry-run to install it.");
  if (crowInstancesSkipped) {
    log("");
    log("⚠️  crow_instances was UNREADABLE in the source — a real recovery would");
    log("    drop it and federation peers would need to RE-ENROLL.");
  }
  process.exit(0);
}

// Only files THIS run created are ever removed below: the rebuilt temp build and,
// in the cross-filesystem path, the same-directory staging file.
let stagingCreated = null;
function removeSwapLeftovers() {
  const removed = [];
  for (const p of [stagingCreated, workDir]) {
    if (!p || !existsSync(p)) continue;
    try {
      rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch (e) {
      log(`⚠️  could not remove ${p}: ${e.message}`);
    }
  }
  if (removed.length) log("Removed this run's temp artifacts:", removed.join(", "));
}

/**
 * Abort a swap that never landed: put back any sidecar already moved aside (the
 * original DB is still in place and must keep its WAL beside it), drop this run's
 * temp artifacts, then exit non-zero. Nothing here is swallowed silently.
 */
function failSwap(msg, movedAside) {
  for (const [src, dst] of movedAside) {
    try {
      renameSync(dst, src);
      log("Restored", dst, "→", src);
    } catch (e) {
      log(`⚠️  could not restore ${dst} → ${src}: ${e.message} — it is still there`);
    }
  }
  removeSwapLeftovers();
  bail(msg);
}

// Move the OLD sidecars aside BEFORE the rebuilt file takes their place. A -wal
// left beside the destination would be replayed against the fresh file (a
// generation it never belonged to). Every failure aborts here — BEFORE the rename
// — so the original DB stays exactly where it is.
const movedAside = [];
for (const ext of ["-wal", "-shm"]) {
  const src = `${DB}${ext}`;
  if (!existsSync(src)) continue;
  const dst = `${src}.pre-swap-${TS}`;
  try {
    renameSync(src, dst);
  } catch (e) {
    failSwap(
      `could not move ${src} aside (${e.message}) — refusing to swap. The original DB is in place.`,
      movedAside,
    );
  }
  movedAside.push([src, dst]);
  log("Moved aside:", src, "→", dst);
}

// Atomic-ish swap: rename the rebuilt file over the destination. rename within the
// same fs is atomic; if TEMP is on a different filesystem, copy+rename via a
// same-dir staging file.
try {
  renameSync(TEMP, DB);
} catch (e) {
  if (e.code === "EXDEV") {
    stagingCreated = `${DB}.rebuilt-${TS}`;
    try {
      copyFileSync(TEMP, stagingCreated);
      renameSync(stagingCreated, DB);
    } catch (e2) {
      failSwap(`swap failed: ${e2.message}`, movedAside);
    }
    try { rmSync(TEMP); } catch { /* best-effort */ }
  } else {
    failSwap(`swap failed: ${e.message}`, movedAside);
  }
}
try { rmSync(workDir, { recursive: true, force: true }); } catch { /* best-effort */ }

log("");
log("✅ RECOVERY COMPLETE — rebuilt DB installed at", DB);
log("");
log("Runbook / next steps:");
log("  1. Corrupt original preserved at:", BACKUP, "(delete once you trust the recovery).");
if (movedAside.length) {
  log("     Its sidecar(s) were moved aside before the swap and kept for evidence:");
  for (const [src, dst] of movedAside) log(`       ${src} → ${dst}`);
}
log("  2. Restart the gateway + pi-bots so they reopen the fresh file:");
log("       sudo systemctl restart crow-gateway   # + crow-pi-bots, etc.");
log("  3. cross_host_calls was intentionally dropped (expendable audit); it now");
log("     stays bounded via the 14-day retention prune + malformed-DB circuit");
log("     breaker (see docs/developers/db-recovery.md).");
if (crowInstancesSkipped) {
  log("");
  log("  ⚠️⚠️  FEDERATION: crow_instances was corrupt and could NOT be salvaged.");
  log("      All federation peers (the home server sync, the cloud VM, etc.) will be REJECTED");
  log("      until they RE-ENROLL / re-pair with this instance. Re-run the pairing");
  log("      flow for each peer.");
} else {
  log("");
  log("  Federation trust anchor (crow_instances) was preserved — peers keep working.");
}
process.exit(0);
