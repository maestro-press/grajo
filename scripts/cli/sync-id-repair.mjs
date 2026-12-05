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
 *   node scripts/cli/sync-id-repair.mjs --fix <table> --remove-rows-above <n>
 *                                       [--from-peer <instance_id>] [--yes <count>]
 *                                       [--force-unverified-holders] [--db <path>]
 *       Remove deliberately chosen rows ABOVE a near-ceiling number. This is the
 *       partner of the boot seed's near-cap rule: the seed ignores a row above
 *       2^39 (SYNC_ID_NEAR_CAP) so the owner's allocator keeps its window, but
 *       that planted row is still there and its number is one the owner can
 *       never use. So:
 *         - <n> must be >= 2^39; below that this refuses (it never touches
 *           ordinary data);
 *         - --from-peer only works on a table with an `instance_id` column (only
 *           memories has one) and restricts the removal to rows that carry that
 *           origin;
 *         - without --yes it is a DRY LISTING — id, origin instance and
 *           created_at per row, plus the count, never the row's content — and it
 *           writes NOTHING;
 *         - --yes <count> must equal the count the listing would remove; then the
 *           same rails as above apply (holder scan, a verified 0600 backup
 *           first), the rows are deleted in ONE transaction, sqlite_sequence is
 *           set to the largest REMAINING id (the sequence row is dropped when the
 *           table is empty), and the ledger's hw.<table> mark is NOT touched —
 *           raising it is --raise-hw's job, never a removal's.
 *       The numbers a removal frees can be used again here; if a paired device
 *       still holds those items, it may send them back (the last line says so).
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
  SYNC_ID_NEAR_CAP,
  WIRE_ID_TABLES,
} from "../../servers/sharing/sync-id-bound.js";
// The repo's ONE "make untrusted text safe to print" helper (bots can write
// sqlite_sequence's name column): control, C1 and bidi characters become a
// visible \uXXXX, so nothing a terminal reads can be forged.
import { safeText } from "./bot-def-reapprove.mjs";

const CEILING = BigInt(SYNC_ID_CEILING);
const NEAR_CAP = BigInt(SYNC_ID_NEAR_CAP);
const GAP_WARN = BigInt(SYNC_ID_GAP_WARN);
const MAX_GAPS_REPORTED = 20;

/** Printed once, after a removal: the numbers are free again on THIS box. */
export const REUSABLE_NUMBERS_NOTICE =
  "The removed numbers can be used again here; if a paired device still holds those items, it may send them back.";

const USAGE = `usage:
  node scripts/cli/sync-id-repair.mjs --check [--db <path>]
  node scripts/cli/sync-id-repair.mjs --fix <table> [--remove-rows-above-ceiling] [--force-unverified-holders] [--db <path>]
  node scripts/cli/sync-id-repair.mjs --fix <table> --remove-rows-above <n> [--from-peer <instance_id>] [--yes <count>] [--force-unverified-holders] [--db <path>]`;

function parseArgs(argv) {
  const out = {
    mode: null, table: null, db: null, removeRows: false, forceHolders: false,
    removeAbove: null, fromPeer: null, yes: null,
  };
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
    else if (a === "--remove-rows-above") out.removeAbove = argv[++i] ?? null;
    else if (a === "--from-peer") out.fromPeer = argv[++i] ?? null;
    else if (a === "--yes") out.yes = argv[++i] ?? null;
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

/** A table's column names, or [] when it cannot be read. */
function columnsOf(db, table) {
  try {
    return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => String(c.name));
  } catch {
    return [];
  }
}

/** How many rows a removal freed, and the sequence afterwards. */
const seqOf = (db, table) => {
  const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").safeIntegers().get(table);
  return row ? BigInt(row.seq) : 0n;
};

/**
 * The rows a `--remove-rows-above <n>` run would delete, in id order: the id, the ORIGIN instance
 * where the table has one, and when the row was created. Never the row's content.
 */
function listAbove(db, table, pk, above, fromPeer) {
  const cols = columnsOf(db, table);
  const select = [
    quoteIdent(pk),
    cols.includes("instance_id") ? "instance_id" : "NULL AS instance_id",
    cols.includes("created_at") ? "created_at" : "NULL AS created_at",
  ];
  let sql = `SELECT ${select.join(", ")} FROM ${quoteIdent(table)} WHERE ${quoteIdent(pk)} > ?`;
  const args = [above];
  if (fromPeer) {
    sql += " AND instance_id = ?";
    args.push(fromPeer);
  }
  sql += ` ORDER BY ${quoteIdent(pk)} ASC`;
  return db.prepare(sql).safeIntegers().all(...args).map((r) => ({
    id: BigInt(r[Object.keys(r)[0]]),
    instance: r.instance_id === null || r.instance_id === undefined ? null : String(r.instance_id),
    createdAt: r.created_at === null || r.created_at === undefined ? null : String(r.created_at),
  }));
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

/**
 * The same rails every write in this command passes: nobody else holds the database (matched by
 * device + inode), and no other user's process could be holding it unseen.
 * @returns {Promise<boolean>} false when the caller must stop (the reason is printed)
 */
async function holderRails(dbPath, forceHolders) {
  const scan = holderScan(dbPath);
  if (!scan) {
    console.error("Cannot tell whether another process has the database open on this host; refusing to write.");
    return false;
  }
  if (scan.holders.length > 0) {
    console.error(`The database is open in another process: ${holdersText(scan.holders)}. Stop Crow first, then run this again.`);
    return false;
  }
  if (scan.unverified > 0 && !forceHolders) {
    console.error(
      `Cannot see the open files of ${scan.unverified} process(es) owned by another user; one of them could be ` +
        "using the database. Stop Crow, then run this again with --force-unverified-holders if you know they are not.",
    );
    return false;
  }
  return true;
}

/**
 * A backup beside the database, created 0600 AT OPEN, written, fsynced and verified (quick_check plus
 * a row count) BEFORE anything is deleted. Throws when the copy does not verify.
 */
async function verifiedBackup(db, dbPath, table) {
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
  return backup;
}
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
  if (!(await holderRails(dbPath, forceHolders))) return 2;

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
    await verifiedBackup(db, dbPath, table);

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

/* ------------------------------------------------- the near-ceiling removal */

/**
 * `--remove-rows-above <n>`: remove the rows an owner has deliberately chosen to drop, after listing
 * them (id, origin, created_at — never content) unless `--yes <count>` matches that listing.
 *
 * The sequence follows the largest REMAINING id (the row is dropped when the table is empty), because
 * AUTOINCREMENT counts the largest row id too. The ledger's `hw.<table>` mark is never touched: it is
 * the owner's (`--raise-hw`), never a removal's.
 */
async function fixAbove(dbPath, table, { above, fromPeer, yesCount, forceHolders }) {
  if (!WIRE_ID_TABLES.includes(table)) {
    console.error(`${safeText(table)} is not one of the synced integer-id tables this can repair (${WIRE_ID_TABLES.join(", ")}).`);
    return 2;
  }

  // The listing runs on a READ-ONLY connection, so a run with no --yes cannot write by accident.
  const probe = new Database(dbPath, { readonly: true, fileMustExist: true });
  let pk;
  let listed;
  try {
    pk = integerPk(probe, table);
    if (!pk || !hasSequence(probe, table)) {
      console.error(`${safeText(table)} has no AUTOINCREMENT sequence with an INTEGER PRIMARY KEY here.`);
      return 2;
    }
    if (fromPeer && !columnsOf(probe, table).includes("instance_id")) {
      console.error(
        `${safeText(table)} has no instance_id column, so --from-peer cannot pick rows in it ` +
          "(of the five synced tables, only memories records the instance a row came from).",
      );
      return 2;
    }
    listed = listAbove(probe, table, pk, above, fromPeer);
  } finally {
    probe.close();
  }

  const where = `above ${above}` + (fromPeer ? ` from ${safeText(fromPeer)}` : "");

  // WITHOUT --yes: the listing, and nothing written.
  if (yesCount === null) {
    if (listed.length === 0) {
      console.log(`${safeText(table)}: no row ${where}.`);
      return 0;
    }
    for (const row of listed) {
      const origin = row.instance ? ` from ${safeText(row.instance)}` : "";
      const created = row.createdAt ? ` created ${safeText(row.createdAt)}` : "";
      console.log(`${safeText(table)}: id ${row.id}${origin}${created}`);
    }
    console.log(
      `${safeText(table)}: ${listed.length} row(s) ${where} would be removed. ` +
        `Nothing was written; re-run with --yes ${listed.length} to remove them.`,
    );
    return 0;
  }

  // WITH --yes: it must be the count this run would really remove.
  if (BigInt(yesCount) !== BigInt(listed.length)) {
    console.error(
      `${safeText(table)}: --yes ${yesCount} does not match the ${listed.length} row(s) ${where} this run ` +
        "would remove. Nothing was written; re-run without --yes to list the rows.",
    );
    return 1;
  }
  if (listed.length === 0) {
    console.log(`${safeText(table)}: no row ${where}.`);
    return 0;
  }

  if (!(await holderRails(dbPath, forceHolders))) return 2;

  const db = new Database(dbPath, { fileMustExist: true });
  try {
    await verifiedBackup(db, dbPath, table);
    const before = seqOf(db, table);
    const t = quoteIdent(table);
    const col = quoteIdent(pk);
    let removed = 0n;
    db.transaction(() => {
      const r = fromPeer
        ? db.prepare(`DELETE FROM ${t} WHERE ${col} > ? AND instance_id = ?`).safeIntegers().run(above, fromPeer)
        : db.prepare(`DELETE FROM ${t} WHERE ${col} > ?`).safeIntegers().run(above);
      removed = BigInt(r.changes);
      const m = db.prepare(`SELECT MAX(${col}) AS m FROM ${t}`).safeIntegers().get().m;
      // AUTOINCREMENT counts the largest row id as well as the sequence, so the sequence follows what
      // remains — and an empty table has no sequence row at all.
      if (m === null) db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(table);
      else db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").safeIntegers().run(BigInt(m), table);
    })();
    const after = seqOf(db, table);
    console.log(`${safeText(table)}: removed ${removed} row(s) above ${above}; sequence ${before} -> ${after}`);
    console.log(safeText(REUSABLE_NUMBERS_NOTICE));
    return 0;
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

  // --remove-rows-above is the deliberately-numbered removal; the flags around it belong to it alone.
  const aboveMode = args.removeAbove !== null;
  if (aboveMode && args.mode !== "fix") {
    console.error(`--remove-rows-above belongs to --fix <table>.\n${USAGE}`);
    return 2;
  }
  if (!aboveMode && (args.fromPeer !== null || args.yes !== null)) {
    console.error(`--from-peer and --yes only apply to --remove-rows-above.\n${USAGE}`);
    return 2;
  }
  let above = null;
  let yesCount = null;
  if (aboveMode) {
    if (args.removeRows) {
      console.error(`--remove-rows-above and --remove-rows-above-ceiling are two different removals; pick one.\n${USAGE}`);
      return 2;
    }
    if (!/^\d{1,19}$/.test(String(args.removeAbove))) {
      console.error("--remove-rows-above needs the item number to remove above, as whole digits.");
      return 2;
    }
    above = BigInt(args.removeAbove);
    if (above < NEAR_CAP) {
      console.error(
        `--remove-rows-above ${args.removeAbove} is below 2^39 (${SYNC_ID_NEAR_CAP}): everything up there is ` +
          "ordinary data, and this command never removes it. Use --check to review the table instead.",
      );
      return 2;
    }
    if (args.fromPeer !== null && String(args.fromPeer).trim() === "") {
      console.error("--from-peer needs the instance id whose rows should be removed.");
      return 2;
    }
    if (args.yes !== null) {
      if (!/^\d{1,9}$/.test(String(args.yes)) || BigInt(args.yes) < 1n) {
        console.error("--yes needs the count the listing shows (a whole number, at least 1).");
        return 2;
      }
      yesCount = BigInt(args.yes);
    }
  }

  const dbPath = path.resolve(args.db || resolveDbPath());
  if (!fs.existsSync(dbPath)) {
    console.error(`No database at ${dbPath}`);
    return 2;
  }
  try {
    if (args.mode === "check") return check(dbPath);
    if (aboveMode) {
      return await fixAbove(dbPath, args.table, {
        above, fromPeer: args.fromPeer, yesCount, forceHolders: args.forceHolders,
      });
    }
    return await fix(dbPath, args.table, { removeRows: args.removeRows, forceHolders: args.forceHolders });
  } catch (err) {
    console.error(`sync-id-repair: ${err?.message ?? err}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code));
}