#!/usr/bin/env node

/**
 * Crow Tax — moving an install's existing capital-gains rows into the ledger.
 *
 * The migration runs once, behind a marker, and never touches the database before
 * a safety backup of it exists: the backup is written first, with its own mode,
 * and any problem with it aborts the whole thing with a plain message. The schema
 * change, the dispositions and the marker are one transaction, so a failure
 * anywhere leaves the database exactly as it was.
 *
 * Existing `tax_returns.data.capitalGains` rows stay where they are (the
 * calculator still reads them); each becomes a disposition flagged for review,
 * because the form box the row belongs in is not known.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/ledger-migration.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { V2_PREFIX, createKeyring } from "../server/crypto.js";
import { aadFor, getKeyring, openJson, sealJson } from "../server/at-rest.js";
import { DEFAULT_HOUSEHOLD, LEDGER_KINDS, TABLE_OF } from "../engine/ledger-schema.js";
import { LedgerMigrationAborted, listRecords, migrateLedger } from "../server/ledger-db.js";
import { mk } from "./helpers/builders.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const OTHER = "test-key-elsewhere-dd";
const MARKER = "ledger_v1_done";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-ledger-migration-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a
// scratch folder here, so no test ever looks inside the worktree.

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

async function openDb(path) {
  const db = createDbClient(path);
  opened.push(db);
  await initTaxTables(db);
  return db;
}

/** Each test gets its own folder and database file, so a backup made by one test
 * is never counted by another. */
function freshPath(name) {
  const dir = join(ROOT, `${name}-${++counted}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, "tax.db");
}

/** One capital-gains row in the shape the tax return stores it. */
function gain(overrides = {}) {
  return {
    description: "Sample Asset",
    dateAcquired: "2021-01-02",
    dateSold: "2024-03-04",
    proceeds: 1500.25,
    costBasis: 1000.5,
    isLongTerm: true,
    ...overrides,
  };
}

async function insertReturn(db, keyring, { id, data, status = "calculated", sealer = keyring }) {
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES (?, ?, ?, ?, ?)",
    args: [
      id,
      data.taxYear,
      data.filingStatus,
      await sealJson(sealer, data, aadFor("tax_returns", "data", id)),
      status,
    ],
  });
}

async function rawData(db, id) {
  const rows = (await db.execute({ sql: "SELECT data FROM tax_returns WHERE id = ?", args: [id] })).rows;
  return rows[0]?.data ?? null;
}

async function tableNames(db) {
  return (await db.execute({
    sql: "SELECT name FROM sqlite_master WHERE type = 'table'",
    args: [],
  })).rows.map((row) => row.name);
}

async function columnsOf(db, table) {
  return (await db.execute(`PRAGMA table_info(${table})`)).rows.map((row) => row.name);
}

async function metaValue(db, key) {
  const rows = (await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] })).rows;
  return rows[0]?.value ?? null;
}

function backupsNextTo(path) {
  return readdirSync(dirname(path)).filter((name) => name.endsWith(".bak"));
}

async function countRows(db, table) {
  return Number((await db.execute({ sql: `SELECT COUNT(*) AS n FROM ${table}`, args: [] })).rows[0].n);
}

describe("Crow Tax — the ledger migration of existing capital gains", () => {
  it("test_legacy_capital_gains_migrate_flagged", async () => {
    const path = freshPath("migrate");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });

    const twoRows = [
      gain(),
      gain({ description: "Second Sample Asset", dateSold: "2024-11-12", proceeds: 2500.5, costBasis: 2000.25 }),
    ];
    const oneRow = [
      gain({ description: "Third Sample Asset", dateSold: "2025-02-03", proceeds: 900.75, costBasis: 400.5, isLongTerm: false }),
    ];
    const badDate = [
      gain({ description: "Fourth Sample Asset", dateSold: "03/04/2023", proceeds: 700.25, costBasis: 500.5 }),
    ];

    await insertReturn(db, keyring, {
      id: "tr-2024",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: twoRows }),
    });
    await insertReturn(db, keyring, {
      id: "tr-2025",
      data: mk({ year: 2025, fs: "mfj", wages: 90000, capitalGains: oneRow }),
    });
    // A purged return and a return with no rows contribute nothing.
    await insertReturn(db, keyring, {
      id: "tr-purged",
      status: "purged",
      data: mk({ year: 2024, fs: "single", wages: 10000, capitalGains: [gain({ description: "Purged Sample Asset" })] }),
    });
    await insertReturn(db, keyring, {
      id: "tr-no-gains",
      data: mk({ year: 2025, fs: "single", wages: 20000, capitalGains: [] }),
    });
    // A sale date that is not a form date becomes the last day of the tax year,
    // with the assumption flagged.
    await insertReturn(db, keyring, {
      id: "tr-bad-date",
      data: mk({ year: 2023, fs: "single", wages: 30000, capitalGains: badDate }),
    });

    const log = [];
    const run = await migrateLedger(db, keyring, {
      log: (line) => log.push(String(line)),
      now: new Date(2026, 10, 19, 14, 5, 9),
    });

    assert.equal(run.alreadyDone, false);
    assert.equal(run.dispositionsMigrated, 4, "two rows from 2024, one from 2025, one from 2023");
    assert.equal(run.returnsMigrated, 3, "the purged return and the empty one are skipped");

    const rows = await listRecords(db, keyring, "dispositions", { householdId: DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.equal(row.box, "unknown", "the form box is not known for an old row");
      assert.equal(row.reviewFlag, "legacy_box_unknown", "each row is flagged for review");
      assert.equal(row.legacy, true, "the row is marked as a migrated one");
      assert.match(String(row.source), /^legacy-return:tr-/, "the return it came from is the source");
    }

    const from2024 = rows.filter((row) => row.source === "legacy-return:tr-2024");
    assert.equal(from2024.length, 2);
    assert.deepEqual(from2024.map((row) => String(row.sourceRowId)).sort(), ["0", "1"], "the row index is the key");
    for (const row of from2024) assert.equal(row.taxYear, 2024);
    assert.deepEqual(from2024.map((row) => row.proceeds).sort(), [1500.25, 2500.5]);
    assert.deepEqual(from2024.map((row) => row.costBasis).sort(), [1000.5, 2000.25]);

    const from2025 = rows.filter((row) => row.source === "legacy-return:tr-2025");
    assert.equal(from2025.length, 1);
    assert.equal(from2025[0].taxYear, 2025);
    assert.equal(from2025[0].proceeds, 900.75);
    assert.equal(from2025[0].costBasis, 400.5);
    assert.equal(from2025[0].isLongTerm, false);
    assert.equal(from2025[0].disposedAt, "2025-02-03");

    assert.equal(rows.filter((row) => row.source === "legacy-return:tr-purged").length, 0, "a purged return is skipped");
    assert.equal(rows.filter((row) => row.source === "legacy-return:tr-no-gains").length, 0, "an empty list migrates nothing");

    // The sale date that is not a form date: the last day of that tax year, and
    // the assumption recorded on the row.
    const assumed = rows.filter((row) => row.source === "legacy-return:tr-bad-date");
    assert.equal(assumed.length, 1);
    assert.equal(assumed[0].disposedAt, "2023-12-31");
    assert.equal(assumed[0].dateSoldAssumed, true);
    assert.equal(assumed[0].taxYear, 2023);

    // The return's own capital-gains rows are left exactly as they were.
    const stored2024 = await openJson(
      keyring,
      await rawData(db, "tr-2024"),
      aadFor("tax_returns", "data", "tr-2024"),
    );
    assert.deepEqual(stored2024.capitalGains, twoRows);
    const stored2025 = await openJson(
      keyring,
      await rawData(db, "tr-2025"),
      aadFor("tax_returns", "data", "tr-2025"),
    );
    assert.deepEqual(stored2025.capitalGains, oneRow);

    // The household column lands on the returns that were already there.
    const returnColumns = await columnsOf(db, "tax_returns");
    assert.ok(returnColumns.includes("household_id"), "tax_returns gains a household_id column");
    const households = (await db.execute({
      sql: "SELECT DISTINCT household_id FROM tax_returns",
      args: [],
    })).rows.map((row) => String(row.household_id));
    assert.deepEqual(households, [DEFAULT_HOUSEHOLD], "every existing return is the default household");

    // Every ledger table is there, under its tax_ name.
    const tables = await tableNames(db);
    for (const kind of LEDGER_KINDS) assert.ok(tables.includes(TABLE_OF[kind]), `${TABLE_OF[kind]} exists`);

    assert.ok(log.length >= 1, `the migration says what it did: ${JSON.stringify(log)}`);
    assert.ok(
      log.some((line) => /legacy|migrat/i.test(line)),
      `one log line describes the run: ${JSON.stringify(log)}`,
    );
  });

  it("test_migration_is_idempotent", async () => {
    const path = freshPath("idempotent");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });
    await insertReturn(db, keyring, {
      id: "tr-repeat",
      data: mk({ year: 2024, fs: "single", wages: 50000, capitalGains: [gain(), gain({ dateSold: "2024-12-30" })] }),
    });

    const first = await migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 10, 0, 0) });
    assert.equal(first.alreadyDone, false);
    const afterFirst = await countRows(db, TABLE_OF.dispositions);
    assert.equal(afterFirst, 2);
    const idsFirst = (await listRecords(db, keyring, "dispositions", { householdId: DEFAULT_HOUSEHOLD }))
      .map((row) => row.id).sort();

    // A second start does no work at all: the marker answers first.
    const second = await migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 10, 0, 15) });
    assert.equal(second.alreadyDone, true);
    assert.equal(await countRows(db, TABLE_OF.dispositions), afterFirst);

    // The marker row is a hint now: deleting it does not make the run happen again, and the
    // rows are still the same.
    await db.execute({ sql: "DELETE FROM tax_meta WHERE key = ?", args: [MARKER] });
    const third = await migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 10, 0, 30) });
    assert.equal(third.alreadyDone, true, "the protection record still says the work is done");
    assert.equal(await countRows(db, TABLE_OF.dispositions), afterFirst, "no duplicate dispositions");
    const idsThird = (await listRecords(db, keyring, "dispositions", { householdId: DEFAULT_HOUSEHOLD }))
      .map((row) => row.id).sort();
    assert.deepEqual(idsThird, idsFirst, "the same rows, not new ones");
  });

  it("test_backup_before_migration", async () => {
    const path = freshPath("backup");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });
    await insertReturn(db, keyring, {
      id: "tr-backup-a",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: [gain()] }),
    });
    await insertReturn(db, keyring, {
      id: "tr-backup-b",
      data: mk({ year: 2025, fs: "mfj", wages: 80000, capitalGains: [gain({ dateSold: "2025-01-02" })] }),
    });

    const log = [];
    const run = await migrateLedger(db, keyring, {
      log: (line) => log.push(String(line)),
      now: new Date(2026, 10, 19, 14, 5, 9),
    });

    assert.ok(run.backupPath, "the path of the safety backup is reported");
    assert.equal(basename(run.backupPath), `${basename(path)}.pre-ledger-20261119-140509.bak`);
    assert.match(basename(run.backupPath), /^.+\.pre-ledger-\d{8}-\d{6}\.bak$/);
    assert.equal(dirname(run.backupPath), dirname(path), "the backup sits next to the database");
    assert.equal(statSync(run.backupPath).mode & 0o777, 0o600, "only the owner may read the backup");

    // The backup is the copy from before the schema change: same returns, no
    // household column, no ledger tables.
    const backup = createDbClient(run.backupPath);
    opened.push(backup);
    assert.equal(await countRows(backup, "tax_returns"), 2, "the backup holds the same returns");
    const backupColumns = await columnsOf(backup, "tax_returns");
    assert.equal(backupColumns.includes("household_id"), false, "the backup is the pre-migration copy");
    const backupTables = await tableNames(backup);
    for (const kind of LEDGER_KINDS) {
      assert.equal(backupTables.includes(TABLE_OF[kind]), false, `${TABLE_OF[kind]} is not in the backup`);
    }

    // The live database did migrate, and the log names the backup in full.
    assert.equal(run.alreadyDone, false);
    assert.equal(run.dispositionsMigrated, 2);
    const tables = await tableNames(db);
    for (const kind of LEDGER_KINDS) assert.ok(tables.includes(TABLE_OF[kind]), `${TABLE_OF[kind]} exists`);
    assert.ok(
      log.some((line) => line.includes(run.backupPath)),
      `a log line carries the full backup path: ${JSON.stringify(log)}`,
    );
  });

  it("test_backup_failure_aborts", async () => {
    const path = freshPath("backup-failure");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });
    await insertReturn(db, keyring, {
      id: "tr-abort",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: [gain(), gain({ dateSold: "2024-09-09" })] }),
    });
    const dataBefore = await rawData(db, "tr-abort");

    // A backup folder that cannot be created: the path runs below a regular file.
    const blocker = join(ROOT, "backup-blocker");
    writeFileSync(blocker, "synthetic text, not a folder");
    const backupDir = join(blocker, "nested");

    await assert.rejects(
      async () => migrateLedger(db, keyring, { log: () => {}, backupDir }),
      (err) => err instanceof LedgerMigrationAborted
        && /safety backup could not be made/.test(err.message)
        && !/\n\s+at\s/.test(err.message),
      "the migration stops with the plain safety-backup message",
    );

    // Nothing changed: no tables, no column, no marker, the returns as they were,
    // and no half-written backup left behind.
    const tables = await tableNames(db);
    for (const kind of LEDGER_KINDS) {
      assert.equal(tables.includes(TABLE_OF[kind]), false, `${TABLE_OF[kind]} was not created`);
    }
    const columns = await columnsOf(db, "tax_returns");
    assert.equal(columns.includes("household_id"), false, "no household column");
    assert.equal(await metaValue(db, MARKER), null, "no done marker");
    assert.equal(await countRows(db, "tax_returns"), 1, "the return is still there");
    assert.equal(await rawData(db, "tr-abort"), dataBefore, "the return is byte-identical");
    assert.deepEqual(backupsNextTo(path), [], "no partial backup file");
  });

  it("test_fresh_database_needs_no_backup", async () => {
    const path = freshPath("fresh");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });

    const run = await migrateLedger(db, keyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);
    assert.equal(run.backupPath, null, "nothing to back up on a database with no returns");
    assert.equal(run.dispositionsMigrated, 0);
    assert.equal(run.returnsMigrated, 0);

    const tables = await tableNames(db);
    for (const kind of LEDGER_KINDS) assert.ok(tables.includes(TABLE_OF[kind]), `${TABLE_OF[kind]} exists`);
    assert.ok((await columnsOf(db, "tax_returns")).includes("household_id"), "the household column is added");
    assert.match(String(await metaValue(db, MARKER)), /^crowtax:v2:/, "the done marker is a sealed note");
    assert.deepEqual(backupsNextTo(path), [], "no backup file was made");
  });

  it("test_unopenable_return_aborts_the_whole_migration", async () => {
    const path = freshPath("atomic");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });

    // This database's own salt with a passphrase that is not the one in use: the
    // row is sealed, but nothing here opens it.
    const salt = Buffer.from((await db.execute({
      sql: "SELECT value FROM tax_meta WHERE key = 'kdf_salt'",
      args: [],
    })).rows[0].value, "hex");
    const elsewhere = createKeyring({ salt, key: OTHER });

    await insertReturn(db, keyring, {
      id: "tr-readable",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: [gain()] }),
    });
    await insertReturn(db, keyring, {
      id: "tr-unreadable",
      sealer: elsewhere,
      data: mk({ year: 2025, fs: "single", wages: 60000, capitalGains: [gain({ dateSold: "2025-05-05" })] }),
    });
    const readableBefore = await rawData(db, "tr-readable");
    const unreadableBefore = await rawData(db, "tr-unreadable");

    await assert.rejects(
      async () => migrateLedger(db, keyring, { log: () => {} }),
      (err) => {
        assert.match(String(err.message), /key|could not be opened|cannot be read/i, String(err.message));
        assert.equal(String(err.message).includes(V2_PREFIX), false, "no stored text in the message");
        assert.doesNotMatch(String(err.message), /\n\s+at\s/, "a plain message, not a stack trace");
        return true;
      },
    );

    // The backup was made first, and then nothing else: the transaction never ran.
    assert.equal(backupsNextTo(path).length, 1, "the safety backup exists");
    const tables = await tableNames(db);
    for (const kind of LEDGER_KINDS) {
      assert.equal(tables.includes(TABLE_OF[kind]), false, `${TABLE_OF[kind]} was not created`);
    }
    assert.equal((await columnsOf(db, "tax_returns")).includes("household_id"), false, "no household column");
    assert.equal(await metaValue(db, MARKER), null, "no done marker: the run is not marked done");
    assert.equal(await rawData(db, "tr-readable"), readableBefore);
    assert.equal(await rawData(db, "tr-unreadable"), unreadableBefore);
  });

  it("test_in_memory_database_backs_up_only_when_it_holds_returns", async () => {
    // An in-memory database has no file to copy, so a run over returns stops.
    const memoryDb = createDbClient(":memory:");
    opened.push(memoryDb);
    await initTaxTables(memoryDb);
    const memoryKeyring = await getKeyring(memoryDb, { key: KEY });
    await insertReturn(memoryDb, memoryKeyring, {
      id: "tr-memory",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: [gain()] }),
    });

    await assert.rejects(
      async () => migrateLedger(memoryDb, memoryKeyring, { log: () => {} }),
      (err) => err instanceof LedgerMigrationAborted && /safety backup could not be made/.test(err.message),
    );
    const memoryTables = await tableNames(memoryDb);
    for (const kind of LEDGER_KINDS) {
      assert.equal(memoryTables.includes(TABLE_OF[kind]), false, `${TABLE_OF[kind]} was not created`);
    }
    assert.equal(await metaValue(memoryDb, MARKER), null, "no done marker");

    // With nothing to back up, an in-memory database migrates.
    const emptyDb = createDbClient(":memory:");
    opened.push(emptyDb);
    await initTaxTables(emptyDb);
    const emptyKeyring = await getKeyring(emptyDb, { key: KEY });
    const run = await migrateLedger(emptyDb, emptyKeyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);
    assert.equal(run.backupPath, null);
    const emptyTables = await tableNames(emptyDb);
    for (const kind of LEDGER_KINDS) assert.ok(emptyTables.includes(TABLE_OF[kind]), `${TABLE_OF[kind]} exists`);
    assert.match(String(await metaValue(emptyDb, MARKER)), /^crowtax:v2:/, "the done marker is a sealed note");
  });
});