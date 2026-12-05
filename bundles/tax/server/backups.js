/**
 * Crow Tax — the safety backups the ledger migration leaves behind.
 *
 * Before the ledger migration changes anything it copies the tax tables (tax_* and tax_meta only, never other bundles' tables) to
 * `<db name>.pre-ledger-<date>-<time>[-n].bak` next to the database file (or in
 * CROW_TAX_LEDGER_BACKUP_DIR), and records the moment and the key in `tax_meta` under
 * `backup:<file name>`. The copy is a plain SQLite file with only those tables: it holds the returns as they were,
 * sealed with the passphrase in use at the time, so a backup made before a passphrase change
 * can only be opened by the passphrase that was replaced.
 *
 * To restore, copy the tax tables back into the live database: never put the whole backup
 * file over crow.db, which holds every other bundle's data.
 *
 * Nothing here deletes anything on its own. A backup goes when the person says so, one file
 * at a time, after a confirmation — and only a file whose name is this database's own
 * backup name is ever touched.
 */
import { lstatSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { backupKeyId } from "./ledger-db.js";

/** The tax_meta key prefix of one backup's record (written by the migration). */
const BACKUP_META_PREFIX = "backup:";

const DUE_DATE = "2027-04-15";
const EXTENDED_DUE_DATE = "2027-10-15";
const NOTICE_TAX_YEAR = 2026;

function firstLine(err) {
  return String(err?.message ?? err ?? "no reason given").split("\n")[0].trim();
}

/** The main database file's path, or null when the database lives in memory. */
async function databaseFile(db) {
  try {
    const rows = (await db.execute("PRAGMA database_list")).rows;
    const main = rows.find((row) => String(row.name) === "main");
    return main?.file ? String(main.file) : null;
  } catch {
    return null;
  }
}

/** The name a backup of this database carries: the database file's own name. */
async function databaseBaseName(db) {
  const file = await databaseFile(db);
  return file ? basename(file) : null;
}

/**
 * The folder backups of this database live in: CROW_TAX_LEDGER_BACKUP_DIR when it is set,
 * else the folder the database file itself is in.
 */
export async function backupDirFor(db) {
  const fromEnv = process.env.CROW_TAX_LEDGER_BACKUP_DIR;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv;
  const file = await databaseFile(db);
  return file ? dirname(file) : null;
}

function escaped(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The one name shape a backup of this database has. */
function namePattern(dbBase) {
  return new RegExp(`^${escaped(dbBase)}\\.pre-ledger-\\d{8}-\\d{6}(-\\d+)?\\.bak$`);
}

/** The record the migration wrote for one backup, or null when there is none. */
async function backupRecord(db, name) {
  try {
    const rows = (await db.execute({
      sql: "SELECT value FROM tax_meta WHERE key = ?",
      args: [`${BACKUP_META_PREFIX}${name}`],
    })).rows;
    const value = rows[0]?.value;
    if (typeof value !== "string" || value === "") return null;
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null; // no tax_meta yet, or a value that is not a record
  }
}

/** The one shape of a key id: the 16 hex characters a sealed record carries. */
const KEY_ID_SHAPE = /^[0-9a-f]{16}$/;

/**
 * Whether a listed backup was made with a passphrase other than the one in use: true when
 * its record names another key, false when it names the key in use, and null when nothing
 * can be said — no record, no passphrase in hand, or a recorded identifier of another
 * shape (an earlier release's), which names no key anything here can compare.
 */
function madeWithOldKey(record, keyring) {
  if (!record || !keyring) return null; // no record, or no passphrase in hand: no answer
  const recorded = typeof record.keyId === "string" ? record.keyId : "";
  if (!KEY_ID_SHAPE.test(recorded)) return null; // an identifier nothing here can read
  let current;
  try {
    current = backupKeyId(keyring);
  } catch {
    return null; // no passphrase in hand: the question cannot be answered
  }
  return recorded !== current;
}

function madeAtOf(record, stat) {
  const recorded = record?.madeAt;
  if (typeof recorded === "string" && !Number.isNaN(Date.parse(recorded))) {
    return new Date(recorded).toISOString();
  }
  return new Date(stat.mtime).toISOString();
}

/**
 * Every safety backup of this database, newest first: its name, where the file is, when it
 * was made, how big it is, and whether the passphrase now in use is the one that made it.
 * A file in the folder that is not a backup of this database is left out of the listing, and
 * listing never changes anything.
 */
export async function listBackups(db, keyring, { backupDir } = {}) {
  const dir = backupDir ? String(backupDir) : await backupDirFor(db);
  const dbBase = await databaseBaseName(db);
  if (!dir || !dbBase) return [];

  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // no folder: no backups
  }

  const pattern = namePattern(dbBase);
  const found = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue; // a folder or a link is not a backup of this database
    if (!pattern.test(entry.name)) continue;
    const path = join(dir, entry.name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    const record = await backupRecord(db, entry.name);
    found.push({
      name: entry.name,
      madeAt: madeAtOf(record, stat),
      sizeBytes: stat.size,
      madeWithOldKey: madeWithOldKey(record, keyring),
    });
  }
  found.sort((a, b) => Date.parse(b.madeAt) - Date.parse(a.madeAt));
  return found;
}

/**
 * Delete one safety backup, after the person confirms it. The name has to be exactly a
 * backup name of this database: no path, no `..`, no other file — a listing that matches
 * loosely is how a delete reaches something it was never asked to touch. The record the
 * migration wrote goes with the file.
 */
export async function deleteBackup(db, { backupDir, name, confirm } = {}) {
  if (confirm !== true) {
    return {
      ok: false,
      message: "Deleting a backup needs your confirmation. Nothing was deleted: confirm, then delete it again.",
    };
  }
  const asked = typeof name === "string" ? name : "";
  const dir = backupDir ? String(backupDir) : await backupDirFor(db);
  const dbBase = await databaseBaseName(db);
  const nothingDeleted = (why) => ({ ok: false, message: `${why} Nothing was deleted.` });

  if (!dir || !dbBase) return nothingDeleted("The folder these backups live in could not be found.");
  const pattern = namePattern(dbBase);
  if (
    asked === ""
    || asked !== basename(asked)
    || asked.includes("/")
    || asked.includes("\\")
    || asked.includes("..")
    || !pattern.test(asked)
  ) {
    return nothingDeleted("That is not the name of a backup of this database.");
  }

  const path = join(dir, asked);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return nothingDeleted(`There is no backup called ${asked} in that folder.`);
  }
  if (!stat.isFile()) return nothingDeleted(`There is no backup file called ${asked} in that folder.`);

  try {
    rmSync(path, { force: true });
  } catch (err) {
    return { ok: false, message: `The backup could not be deleted (${firstLine(err)}).` };
  }
  try {
    await db.execute({ sql: "DELETE FROM tax_meta WHERE key = ?", args: [`${BACKUP_META_PREFIX}${asked}`] });
  } catch {
    // No tax_meta: there was no record to remove, and the file is gone either way.
  }
  return { ok: true, message: `Backup ${asked} was deleted.` };
}

/**
 * Whether the person may hear about deleting a backup now: a filed return for the notice
 * year whose due date (or extended due date) has passed, and a backup still on disk. Pure:
 * it reads nothing, and nothing is ever deleted without a person asking.
 */
export function backupNotice({ returns = [], today = new Date(), backupCount = 0 } = {}) {
  const none = { show: false, message: "" };
  if (!(Number(backupCount) > 0)) return none;

  const day = (today instanceof Date ? today : new Date(today)).toISOString().slice(0, 10);
  const passed = (dueDate) => day > dueDate;

  const mayGo = (Array.isArray(returns) ? returns : []).some((row) => {
    if (Number(row?.tax_year) !== NOTICE_TAX_YEAR) return false;
    if (String(row?.status ?? "") !== "filed") return false;
    const extended = row?.extension_filed === true || Number(row?.extension_filed) === 1;
    return passed(extended ? EXTENDED_DUE_DATE : DUE_DATE);
  });
  if (!mayGo) return none;

  return {
    show: true,
    message: `The ${NOTICE_TAX_YEAR} return is filed and its due date has passed, so the safety backup `
      + "taken before the ledger was set up is no longer needed. You can delete the pre-migration backup now: "
      + "nothing here deletes it on its own.",
  };
}

/**
 * A word about backups made with a passphrase that has since been replaced: only the old
 * passphrase opens those files, so they are worth deleting once nothing needs them.
 */
export function rotationNotice(backups = []) {
  const old = (Array.isArray(backups) ? backups : []).filter((entry) => entry?.madeWithOldKey === true);
  if (old.length === 0) return { show: false, names: [], message: "" };
  const names = old.map((entry) => String(entry.name));
  return {
    show: true,
    names,
    message: "The tax passphrase was changed. These backups were made with the old passphrase: "
      + `${names.join(", ")}. Delete them when you no longer need them.`,
  };
}