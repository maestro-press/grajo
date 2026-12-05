#!/usr/bin/env node
/**
 * `sync-id-repair` — find and repair the AUTOINCREMENT numbers a synced row
 * moved (S28, servers/sharing/sync-id-bound.js).
 *
 * Before S28 a peer could send a row whose integer id was near the int64
 * maximum; this instance wrote it, its sqlite_sequence jumped with it, and every
 * later insert into that table fails with "database or disk is full"
 * (SQLITE_FULL). New code refuses such ids at the absolute ceiling (2^40) — but
 * a database poisoned BEFORE that code ran, or by something writing crow.db
 * directly, still needs this command.
 *
 *   node scripts/cli/sync-id-repair.mjs --check [--db <path>]
 *       Read-only. For each of the five tables a synced id can reach
 *       (WIRE_ID_TABLES) it lists rows above 2^40, a sqlite_sequence more than
 *       10,000 past its largest id, and any GAP of more than 10,000 between two
 *       consecutive ids (a lone high row). Exit 0: nothing found. Exit 1:
 *       something found. Exit 2: an error.
 *
 *   node scripts/cli/sync-id-repair.mjs --fix <table> [--remove-rows-above-ceiling]
 *                                       [--force-unverified-holders] [--db <path>]
 *       Stop the Crow gateway (and anything else that has the database open)
 *       first: this refuses while another process holds the file, and it
 *       refuses when it cannot SEE every process (another user's) unless
 *       --force-unverified-holders says to go on. Holders are found by comparing
 *       the device and inode of every /proc/<pid>/fd target with the database's,
 *       so a hard link (or a -wal/-shm) is still the same file. Writes a backup
 *       beside the database (`<name>.sync-id-repair-<stamp>.db`, created 0600,
 *       fsynced, verified by quick_check + row count) BEFORE touching anything.
 *       A row ABOVE the ceiling (the poisoned row itself) has to be removed,
 *       because AUTOINCREMENT counts the largest row id too: that needs
 *       --remove-rows-above-ceiling, and the row stays in the backup. The
 *       sequence is then set to the largest REMAINING id. Without
 *       --remove-rows-above-ceiling (nothing removed) the sequence is LEFT AS IT
 *       IS, and the output says why: lowering it could hand out ids a peer still
 *       holds.
 *
 * The database defaults to this instance's (CROW_DB_PATH, else
 * <CROW_HOME>/data/crow.db).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { resolveDbPath } from "../../servers/db.js";
import { dbHolders, holdersText } from "../restore-db.mjs";
import {
  SYNC_ID_CEILING,
  SYNC_ID_GAP_WARN,
  WIRE_ID_TABLES,
} from "../../servers/sharing/sync-id-bound.js";
// The repo's ONE "make untrusted text safe to print" helper (bots can write
// sqlite_sequence's name column): control, C1 and bidi characters become a
// visible \uXXXX, so nothing a terminal reads can be forged.
import { safeText } from "./bot-def-reapprove.mjs";

const CEILING = BigInt(SYNC_ID_CEILING);
const GAP_WARN = BigInt(SYNC_ID_GAP_WARN);
const MAX_GAPS_REPORTED = 20;

const USAGE = `usage:
  node scripts/cli/sync-id-repair.mjs --check [--db <path>]
  node scripts/cli/sync-id-repair.mjs --fix <table> [--remove-rows-above-ceiling] [--force-unverified-holders] [--db <path>]`;

function parseArgs(argv) {
  const out = { mode: null, table: null, db: null, removeRows: false, forceHolders: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") {
      if (out.mode) return { mode: "bad" };
      out.mode = "check";
    } else if (a === "--fix") {
      if (out.mode) return { mode: "bad" };
      out.mode = "fix";
      out.table = argv[++i] ?? null;
    } else if (a === "--db") out.db = argv[++i] ?? null;
    else if (a === "--remove-rows-above-ceiling") out.removeRows = true;
    else if (a === "--force-unverified-holders") out.forceHolders = true;
    else return { mode: "bad" };
  }
  return out;
}

const quoteIdent = (n) => `"${String(n).replace(/"/g, '""')}"`;

/**
 * The column a synced id would overwrite: the table's single INTEGER PRIMARY
 * KEY (SQLite aliases it to the rowid, and that is what raises the table's
 * sqlite_sequence). Read from the table itself rather than assumed to be named
 * `id` — these five tables happen to call it that, and a sixth would not have to.
 */
function integerPk(db, table) {
  try {
    const pk = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().filter((c) => Number(c.pk) > 0);
    if (pk.length !== 1 || !/^INTEGER$/i.test(String(pk[0].type))) return null;
    return String(pk[0].name);
  } catch {
    return null;
  }
}

function hasSequence(db, table) {
  try {
    return Boolean(db.prepare("SELECT 1 AS one FROM sqlite_sequence WHERE name = ?").get(table));
  } catch {
    return false;
  }
}

/** One table's numbers as BigInt (a poisoned value does not fit a JS number). */
function inspect(db, table) {
  const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").safeIntegers().get(table);
  const seq = seqRow ? BigInt(seqRow.seq) : 0n;
  const pk = integerPk(db, table);
  if (!pk) return { table, seq, pk: null, maxId: null, above: 0n };
  const t = quoteIdent(table);
  const col = quoteIdent(pk);
  const maxId = db.prepare(`SELECT MAX(${col}) AS m FROM ${t}`).safeIntegers().get().m;
  const above = db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE ${col} > ?`).safeIntegers().get(CEILING).n;
  return {
    table,
    seq,
    pk,
    maxId: maxId === null ? 0n : BigInt(maxId),
    above: BigInt(above),
  };
}

/**
 * States only --remove-rows-above-ceiling can repair: the poisoned row itself.
 * A sequence that is merely ahead is NOT one of them (see sequenceNote).
 */
function problems(info) {
  return info.above > 0n ? [`${info.above} row(s) with an id above 2^40`] : [];
}

/** A sequence that is merely ahead: reported, never lowered (it could reuse ids). */
function sequenceNote(info) {
  if (info.above > 0n) return null;
  if (info.seq > CEILING) {
    return `sqlite_sequence ${info.seq} is above 2^40; left as it is — nothing here is removed, and lowering it could reuse ids a peer still holds`;
  }
  if (info.maxId !== null && info.seq > info.maxId + GAP_WARN) {
    return `sqlite_sequence ${info.seq} is more than ${GAP_WARN} past the largest id ${info.maxId}; left as it is — lowering it could reuse ids a peer still holds`;
  }
  return null;
}

/**
 * Consecutive keys further apart than 10,000 — one lone high row shows up here
 * even when nothing above the ceiling was written. Window query:
 * `key - lag(key) over (order by key)`, on the table's INTEGER PRIMARY KEY
 * column (in these five tables it is named `id`).
 */
function gapsOf(db, table) {
  const pk = integerPk(db, table);
  if (!pk) return [];
  const col = quoteIdent(pk);
  let rows;
  try {
    rows = db.prepare(
      `SELECT ${col} AS key_id, ${col} - lag(${col}) OVER (ORDER BY ${col}) AS gap
         FROM ${quoteIdent(table)} ORDER BY ${col}`,
    ).safeIntegers().all();
  } catch {
    return [];
  }
  const out = [];
  for (const r of rows) {
    if (r.gap === null || r.gap === undefined) continue;
    // A REAL can come back when a difference overflows int64 (a poisoned id
    // plus a negative one); it has no exact BigInt reading, so it is skipped
    // rather than thrown over.
    let gap;
    let id;
    try {
      gap = BigInt(r.gap);
      id = BigInt(r.key_id);
    } catch {
      continue;
    }
    if (gap <= GAP_WARN) continue;
    out.push({ id, gap });
    if (out.length >= MAX_GAPS_REPORTED) break;
  }
  return out;
}

function check(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    let problemsFound = 0;
    let reviewFound = 0;
    // ONLY the five known table names are iterated: sqlite_sequence's own name
    // column is writable by anything that can write crow.db, so it is never used
    // as a table name and never printed unescaped.
    for (const table of WIRE_ID_TABLES) {
      if (!hasSequence(db, table)) continue;
      const info = inspect(db, table);
      const bad = problems(info);
      for (const line of bad) console.log(`${safeText(table)}: ${line}`);
      if (bad.length > 0) problemsFound++;
      const note = sequenceNote(info);
      if (note) console.log(`${safeText(table)}: ${note}`);
      for (const g of gapsOf(db, table)) {
        console.log(`${safeText(table)}: gap of ${g.gap} before id ${g.id} (more than the 10,000 Crow allows)`);
        reviewFound++;
      }
    }
    if (problemsFound === 0 && reviewFound === 0) {
      console.log("No poisoned sequence found.");
      return 0;
    }
    if (problemsFound > 0) {
      console.log(`\n${problemsFound} table(s) need repair. Stop Crow, then run --fix <table> with --remove-rows-above-ceiling.`);
      return 1;
    }
    console.log("\nCheck the lines above: a lone id far past its neighbours is worth a look even when nothing above 2^40 was written.");
    return 1;
  } finally {
    db.close();
  }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/* ---------------------------------------------------------------- holders */

function identityOf(file) {
  try {
    const st = fs.statSync(file);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function commOf(pid) {
  try {
    const comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    if (comm) return comm;
  } catch { /* no procfs (or not ours to read) */ }
  return "?";
}

/**
 * Linux: which OTHER processes hold the database, its -wal or its -shm, decided
 * by comparing the DEVICE and INODE of each open descriptor's target with the
 * database file's — never by path, so a hard link, a renamed copy of the same
 * file or a "(deleted)" descriptor is still recognised as the same file.
 *
 * A process whose fd directory we may not list belongs to another user: it could
 * hold the database and we would never see it, so it is counted as UNVERIFIED
 * rather than skipped. null when the host gives no way to tell at all.
 */
function procFsHoldersByInode(dbPath) {
  const wanted = new Set();
  for (const suffix of ["", "-wal", "-shm"]) {
    const id = identityOf(dbPath + suffix);
    if (id) wanted.add(`${id.dev}:${id.ino}`);
  }
  let entries = null;
  try { entries = fs.readdirSync("/proc"); } catch { return null; }
  const holders = [];
  let unverified = 0;
  let sawAny = false;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch (err) {
      if (err && (err.code === "EACCES" || err.code === "EPERM")) unverified++;
      continue;
    }
    sawAny = true;
    let holds = false;
    for (const fd of fds) {
      let id;
      try {
        const st = fs.statSync(`/proc/${pid}/fd/${fd}`);
        id = `${st.dev}:${st.ino}`;
      } catch {
        continue;
      }
      if (wanted.has(id)) { holds = true; break; }
    }
    if (holds) holders.push({ pid, comm: commOf(pid) });
  }
  if (!sawAny && unverified === 0) return null;
  return { holders: holders.sort((a, b) => a.pid - b.pid), unverified };
}

/** The holder scan: inode-based on Linux, restore-db's lsof fallback elsewhere. */
export function holderScan(dbPath) {
  if (process.platform === "linux") {
    const found = procFsHoldersByInode(dbPath);
    if (found) return found;
  }
  const found = dbHolders(dbPath);
  if (!found) return null;
  return { holders: found.holders, unverified: found.unreadable };
}

/* -------------------------------------------------------------------- fix */

function reserveBackup(file) {
  // Created 0600 AT OPEN: the backup holds every row a bot may have planted,
  // including the poisoned one, and nothing else on the host may read it.
  const fd = fs.openSync(file, "wx", 0o600);
  fs.closeSync(fd);
}

function fsyncFile(file) {
  const fd = fs.openSync(file, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function fix(dbPath, table, { removeRows, forceHolders }) {
  const scan = holderScan(dbPath);
  if (!scan) {
    console.error("Cannot tell whether another process has the database open on this host; refusing to write.");
    return 2;
  }
  if (scan.holders.length > 0) {
    console.error(`The database is open in another process: ${holdersText(scan.holders)}. Stop Crow first, then run this again.`);
    return 2;
  }
  if (scan.unverified > 0 && !forceHolders) {
    console.error(
      `Cannot see the open files of ${scan.unverified} process(es) owned by another user; one of them could be ` +
        "using the database. Stop Crow, then run this again with --force-unverified-holders if you know they are not.",
    );
    return 2;
  }

  const db = new Database(dbPath, { fileMustExist: true });
  try {
    if (!hasSequence(db, table) || !integerPk(db, table)) {
      console.error(`${safeText(table)} has no AUTOINCREMENT sequence with an INTEGER PRIMARY KEY here.`);
      return 2;
    }
    const before = inspect(db, table);
    if (before.above > 0n && !removeRows) {
      console.error(
        `${safeText(table)} holds ${before.above} row(s) with an id above 2^40. SQLite counts the largest id as ` +
          "well as the sequence, so the sequence cannot be repaired while they exist. Run again with " +
          "--remove-rows-above-ceiling to remove them (they stay in the backup this command writes first).",
      );
      return 1;
    }
    if (problems(before).length === 0) {
      const note = sequenceNote(before);
      console.log(`${safeText(table)}: nothing to repair.`);
      if (note) console.log(`${safeText(table)}: ${note}`);
      return 0;
    }

    // A verified backup first: created 0600 at open, written, fsynced, checked.
    const dir = path.dirname(dbPath);
    const backup = path.join(dir, `${path.basename(dbPath, ".db")}.sync-id-repair-${stamp()}.db`);
    reserveBackup(backup);
    await db.backup(backup);
    fsyncFile(backup);
    const copy = new Database(backup, { readonly: true, fileMustExist: true });
    try {
      const qc = copy.pragma("quick_check", { simple: true });
      if (qc !== "ok") throw new Error(`backup quick_check: ${qc}`);
      const t = quoteIdent(table);
      const a = copy.prepare(`SELECT COUNT(*) AS n FROM ${t}`).safeIntegers().get().n;
      const b = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).safeIntegers().get().n;
      if (a !== b) throw new Error("backup row count differs from the database");
    } finally {
      copy.close();
    }
    console.log(`Backup written and verified: ${backup}`);

    const t = quoteIdent(table);
    const col = quoteIdent(before.pk);
    let removed = 0n;
    db.transaction(() => {
      if (removeRows && before.above > 0n) {
        const r = db.prepare(`DELETE FROM ${t} WHERE ${col} > ?`).safeIntegers().run(CEILING);
        removed = BigInt(r.changes);
        // AUTOINCREMENT counts the largest row id, so the sequence follows the rows
        // that are still here — and only because rows were removed above.
        const m = db.prepare(`SELECT MAX(${col}) AS m FROM ${t}`).safeIntegers().get().m;
        db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").safeIntegers().run(m === null ? 0n : BigInt(m), table);
      }
    })();

    const after = inspect(db, table);
    if (removed > 0n) {
      console.log(`${safeText(table)}: removed ${removed} row(s) above 2^40; sequence ${before.seq} -> ${after.seq}`);
    } else {
      console.log(`${safeText(table)}: sequence left at ${after.seq} — no rows were removed, and lowering it could reuse ids a peer still holds.`);
    }
    return problems(after).length === 0 ? 0 : 1;
  } finally {
    db.close();
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const needsTable = args.mode === "fix";
  if (!args.mode || args.mode === "bad" || (needsTable && !args.table)) {
    console.error(USAGE);
    return 2;
  }
  const dbPath = path.resolve(args.db || resolveDbPath());
  if (!fs.existsSync(dbPath)) {
    console.error(`No database at ${dbPath}`);
    return 2;
  }
  try {
    if (args.mode === "check") return check(dbPath);
    return await fix(dbPath, args.table, { removeRows: args.removeRows, forceHolders: args.forceHolders });
  } catch (err) {
    console.error(`sync-id-repair: ${err?.message ?? err}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}