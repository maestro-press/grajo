#!/usr/bin/env node

/**
 * Crow Tax — the rules the ledger layer's review fixes add.
 *
 * What these tests describe:
 *   - a migrated legacy row keeps the row it came from, whole, inside the sealed payload;
 *   - one migration run at a time, however many starts arrive together;
 *   - a carryover belongs to an owner, and a joint/separate change is either added up or
 *     held for review;
 *   - a carryover is never handed to another owner, and a return that is not joint is never
 *     given two owners' records added up;
 *   - a run that finds the migration already done removes the backup it just made;
 *   - a missing figure stays missing instead of becoming a zero;
 *   - a migrated row is stale for a listing that asks for live rows only;
 *   - the fields a digital-asset disposition and a transfer need are checked;
 *   - a stored result with no ledger digest is "unknown", not out of date;
 *   - the row key is an HMAC over kind, source and source row id, re-derived on read;
 *   - a year range keeps the kinds that belong to no single year;
 *   - a backup is owner-only, and a copy that failed leaves nothing behind;
 *   - the allocation fields an account may carry;
 *   - a write into an already-filed year says so.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/ledger-fix.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, getKeyring, returnStatusMac, sealJson } from "../server/at-rest.js";
import * as S from "../engine/ledger-schema.js";
import * as L from "../server/ledger-db.js";
import { mk } from "./helpers/builders.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const MARKER = "ledger_v1_done";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-ledger-fix-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a
// scratch folder here, so nothing in this run looks inside the worktree.

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

/** One scratch folder of this test file's own. */
function scratchDir(name) {
  const dir = join(ROOT, `${name}-${++counted}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A database path in a fresh folder, so a backup made here is never counted by another. */
function freshPath(name) {
  return join(scratchDir(name), "tax.db");
}

/** The return tables, and nothing of the ledger: the shape an install had before the
 * migration ran. */
async function openDb(path) {
  const db = createDbClient(path);
  opened.push(db);
  await initTaxTables(db);
  return db;
}

/** A database with the return tables and the ledger's seven tables both. */
async function freshDb(name) {
  const db = await openDb(freshPath(name));
  await L.ensureLedgerSchema(db);
  return db;
}

/** One capital-gains row in the shape a saved return stores it. */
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

/** One sealed return row, written in the shape an earlier run of the server left it. */
async function insertReturn(db, keyring, { id, data, status = "calculated" }) {
  await db.execute({
    sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status) VALUES (?, ?, ?, ?, ?)",
    args: [
      id,
      data.taxYear,
      data.filingStatus,
      await sealJson(keyring, data, aadFor("tax_returns", "data", id)),
      status,
    ],
  });
}

async function metaValue(db, key) {
  const rows = (await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = ?", args: [key] })).rows;
  return rows[0]?.value ?? null;
}

async function columnsOf(db, table) {
  return (await db.execute(`PRAGMA table_info(${table})`)).rows.map((row) => String(row.name));
}

/** The .bak files in one folder; a folder that is not there holds none. */
function backupsIn(dir) {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".bak"));
  } catch {
    return [];
  }
}

/** A plain-language message: nothing a non-technical person cannot read, and no schema
 * wording. */
function isPlainMessage(message) {
  return typeof message === "string"
    && message.length > 0
    && !/zod|invalid_enum|expected one of|[{}]/i.test(message);
}

/** The review notes a record carries, as a list, whether they were stored as one value or
 * as a list. */
function reviewFlags(record) {
  const value = record?.needsReview;
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((entry) => String(entry));
}

describe("Crow Tax — the ledger layer's review fixes", () => {
  it("test_migration_keeps_legacy_original", async () => {
    const db = await openDb(freshPath("legacy-original"));
    const keyring = await getKeyring(db, { key: KEY });

    // A legacy row an importer wrote with two fields of its own: a collectible flag and
    // a note. Neither is a field this ledger names, so nothing but the whole row keeps
    // them.
    const original = {
      description: "Sample Collectible Holding",
      dateAcquired: "2020-05-06",
      dateSold: "2024-08-09",
      proceeds: 2400.5,
      costBasis: 1100.25,
      isLongTerm: true,
      isCollectible: true,
      memo: "synthetic reviewer note",
    };
    await insertReturn(db, keyring, {
      id: "tr-original",
      data: mk({ year: 2024, fs: "single", wages: 50000, capitalGains: [original] }),
    });

    const run = await L.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);

    const rows = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].legacyOriginal, original, "the whole original row is kept verbatim");
    assert.equal(rows[0].legacyOriginal.isCollectible, true, "a field this ledger does not name survives");
    assert.equal(rows[0].legacyOriginal.memo, "synthetic reviewer note");

    // The kept row lives inside the sealed payload, not in the clear.
    const raw = (await db.execute({
      sql: `SELECT payload FROM ${S.TABLE_OF.dispositions} WHERE id = ?`,
      args: [rows[0].id],
    })).rows[0];
    assert.equal(String(raw.payload).includes("isCollectible"), false, "the original row is sealed");
    assert.equal(String(raw.payload).includes("synthetic reviewer note"), false, "the original row is sealed");
  });

  it("test_concurrent_migration", async () => {
    const dir = scratchDir("concurrent");
    const path = join(dir, "tax.db");
    const backupDir = join(dir, "backups");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });

    await insertReturn(db, keyring, {
      id: "tr-concurrent",
      data: mk({
        year: 2025,
        fs: "single",
        wages: 30000,
        capitalGains: [gain(), gain({ dateSold: "2025-06-06" }), gain({ dateSold: "2025-07-07" })],
      }),
    });

    // Two starts at the same moment, as two entry points into the same boot would give.
    const [first, second] = await Promise.all([
      L.migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 9, 0, 0), backupDir }),
      L.migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 9, 0, 0), backupDir }),
    ]);
    assert.ok(first && second, "both starts resolve");
    assert.equal(
      [first, second].filter((run) => run.alreadyDone === true).length,
      1,
      "exactly one of the two starts did the work",
    );
    assert.equal(backupsIn(backupDir).length, 1, "one safety backup, not one per start");

    let rows = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 3, "no disposition was written twice");
    const idsFirst = rows.map((row) => row.id).sort();
    assert.equal(new Set(idsFirst).size, 3, "three records, three ids");

    // Two more starts one after the other: the marker and the household column answer,
    // and the rows keep the ids they were given.
    const third = await L.migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 9, 0, 1), backupDir });
    assert.equal(third.alreadyDone, true);
    const fourth = await L.migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 9, 0, 2), backupDir });
    assert.equal(fourth.alreadyDone, true);

    assert.match(String(await metaValue(db, MARKER)), /^crowtax:v2:/, "the done marker is a sealed note");
    assert.ok((await columnsOf(db, "tax_returns")).includes("household_id"), "the household column is there");

    rows = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map((row) => row.id).sort(), idsFirst, "each disposition keeps its id");

    // The marker is a hint: deleting it does not make the migration run again, and the rows
    // keep the ids they were given.
    await db.execute({ sql: "DELETE FROM tax_meta WHERE key = ?", args: [MARKER] });
    const again = await L.migrateLedger(db, keyring, { log: () => {}, now: new Date(2026, 10, 19, 9, 0, 3), backupDir });
    assert.equal(again.alreadyDone, true, "the protection record still says the work is done");
    rows = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 3, "no duplicate dispositions");
    assert.deepEqual(rows.map((row) => row.id).sort(), idsFirst, "never re-sealed under a new id");
  });

  it("test_carryover_owner_and_status", async () => {
    const db = await freshDb("carryover-owner");
    const keyring = await getKeyring(db, { key: KEY });
    const H = "carryover-household";

    const write = (fields) => L.setCarryover(db, keyring, {
      householdId: H,
      carrySource: "prior_return",
      ...fields,
    });
    const ask = (taxYear, filingStatus, owner) => L.carryoverFor(db, keyring, {
      householdId: H,
      taxYear,
      filingStatus,
      ...(owner === undefined ? {} : { owner }),
    });
    const listing = (taxYear) => L.listRecords(db, keyring, "carryovers", { householdId: H, taxYear });

    // The owner is the taxpayer unless another is named, and the row's own key says which
    // year and which owner it is.
    await write({ taxYear: 2030, shortTerm: 100, longTerm: 20, filingStatusAtOrigin: "single" });
    let rows = await listing(2030);
    assert.equal(rows.length, 1);
    assert.equal(String(rows[0].sourceRowId), "2030:taxpayer", "the key names the year and the owner");
    assert.equal(rows[0].owner, "taxpayer", "the owner is the taxpayer by default");

    // An owner this ledger does not keep is refused in plain words.
    await assert.rejects(
      () => write({ taxYear: 2030, owner: "dependent", shortTerm: 1, longTerm: 0, filingStatusAtOrigin: "single" }),
      (err) => err instanceof S.LedgerValidationError && isPlainMessage(err.message),
      "an unknown owner is a plain validation error",
    );

    // Two owners in one year are two records.
    await write({ taxYear: 2030, owner: "spouse", shortTerm: 40, longTerm: 5, filingStatusAtOrigin: "single" });
    rows = await listing(2030);
    assert.equal(rows.length, 2, "one record per owner in a year");
    assert.deepEqual(
      rows.map((row) => String(row.sourceRowId)).sort(),
      ["2030:spouse", "2030:taxpayer"],
    );

    // The same owner written again replaces that owner's record, and only that one.
    await write({ taxYear: 2030, owner: "taxpayer", shortTerm: 150, longTerm: 30, filingStatusAtOrigin: "single", carrySource: "guided_entry" });
    rows = await listing(2030);
    assert.equal(rows.length, 2, "the same owner is the same record");
    const taxpayer = rows.find((row) => row.owner === "taxpayer");
    assert.equal(taxpayer.shortTerm, 150, "the later write is the one that counts");
    assert.equal(taxpayer.longTerm, 30);
    assert.equal(taxpayer.carrySource, "guided_entry");

    // (a) Two separate returns' carryovers, asked for on one joint return: each spouse's
    // own figures are known, so the two add up, short and long separately.
    await write({ taxYear: 2031, owner: "taxpayer", shortTerm: 500, longTerm: 200, filingStatusAtOrigin: "mfs" });
    await write({ taxYear: 2031, owner: "spouse", shortTerm: 300, longTerm: 100, filingStatusAtOrigin: "mfs" });
    const added = await ask(2031, "mfj");
    assert.ok(!added.blocked, "two separate carryovers add up on a joint return");
    assert.equal(added.shortTerm, 800, "the short-term losses add up");
    assert.equal(added.longTerm, 300, "the long-term losses add up");

    // (d) The same year asked for on a separate return: one owner's own figures when the
    // owner is named, review when both are there and nobody says whose.
    const onlyTaxpayer = await ask(2031, "mfs", "taxpayer");
    assert.ok(!onlyTaxpayer.blocked);
    assert.equal(onlyTaxpayer.shortTerm, 500, "only the named owner's numbers");
    assert.equal(onlyTaxpayer.longTerm, 200);
    const onlySpouse = await ask(2031, "mfs", "spouse");
    assert.ok(!onlySpouse.blocked);
    assert.equal(onlySpouse.shortTerm, 300);
    assert.equal(onlySpouse.longTerm, 100);
    const bothOwners = await ask(2031, "mfs");
    assert.equal(bothOwners.blocked, true, "two owners and no owner named needs review");
    assert.equal(bothOwners.needsReview, "carryover split needs review");
    assert.equal("shortTerm" in bothOwners, false, "no numbers are offered");
    assert.equal("longTerm" in bothOwners, false);

    // (b) A joint return's carryover asked for on any separate-shaped return: how a joint
    // carryover splits is not decided anywhere, so the figures are withheld.
    await write({ taxYear: 2032, owner: "joint", shortTerm: 700, longTerm: 250, filingStatusAtOrigin: "mfj" });
    const jointToJoint = await ask(2032, "mfj");
    assert.ok(!jointToJoint.blocked, "a joint carryover on a joint return passes");
    assert.equal(jointToJoint.shortTerm, 700);
    assert.equal(jointToJoint.longTerm, 250);
    for (const asked of ["mfs", "single", "hoh", "qw"]) {
      const blocked = await ask(2032, asked);
      assert.equal(blocked.blocked, true, `joint to ${asked} is blocked`);
      assert.equal(blocked.needsReview, "carryover split needs review");
      assert.match(String(blocked.message), /carryover split needs review/);
      assert.match(String(blocked.message), /1\.1212-1\(c\)/);
      assert.equal("shortTerm" in blocked, false, `joint to ${asked} offers no numbers`);
      assert.equal("longTerm" in blocked, false);
    }

    // (c) Any other change of status passes the figures through.
    await write({ taxYear: 2033, shortTerm: 600, longTerm: 150, filingStatusAtOrigin: "single" });
    const singleToJoint = await ask(2033, "mfj");
    assert.ok(!singleToJoint.blocked, "single to joint passes");
    assert.equal(singleToJoint.shortTerm, 600);
    assert.equal(singleToJoint.longTerm, 150);

    await write({ taxYear: 2034, shortTerm: 400, longTerm: 100, filingStatusAtOrigin: "hoh" });
    const hohToSingle = await ask(2034, "single");
    assert.ok(!hohToSingle.blocked, "head of household to single passes");
    assert.equal(hohToSingle.shortTerm, 400);
    assert.equal(hohToSingle.longTerm, 100);

    // A year with no carryover at all still answers null.
    assert.equal(await ask(2035, "single"), null);
  });

  it("test_carryover_foreign_owner_never_passes", async () => {
    const db = await freshDb("carryover-foreign-owner");
    const keyring = await getKeyring(db, { key: KEY });
    const H = "carryover-foreign-household";

    // One record: the taxpayer's own, out of a separate return.
    await L.setCarryover(db, keyring, {
      householdId: H,
      taxYear: 2040,
      shortTerm: 4000,
      longTerm: 0,
      filingStatusAtOrigin: "mfs",
      carrySource: "prior_return",
    });

    // The spouse's own separate return is not the taxpayer's carryover to use: with no
    // record of the spouse's own, the spouse is given nothing at all.
    assert.equal(
      await L.carryoverFor(db, keyring, { householdId: H, taxYear: 2040, filingStatus: "mfs", owner: "spouse" }),
      null,
      "another owner's carryover is never passed through",
    );

    // The taxpayer's own return still gets that record's figures.
    const mine = await L.carryoverFor(db, keyring, {
      householdId: H,
      taxYear: 2040,
      filingStatus: "mfs",
      owner: "taxpayer",
    });
    assert.ok(mine, "the taxpayer's own return gets the record");
    assert.ok(!mine.blocked, "the taxpayer's own record needs no review");
    assert.equal(mine.shortTerm, 4000, "the taxpayer's own short-term figure");
    assert.equal(mine.longTerm, 0);
  });

  it("test_carryover_non_joint_never_sums", async () => {
    const db = await freshDb("carryover-non-joint");
    const keyring = await getKeyring(db, { key: KEY });
    const H = "carryover-non-joint-household";

    // Each spouse's own record for the same year, both out of separate returns.
    await L.setCarryover(db, keyring, {
      householdId: H,
      taxYear: 2041,
      owner: "taxpayer",
      shortTerm: 500,
      longTerm: 200,
      filingStatusAtOrigin: "mfs",
      carrySource: "prior_return",
    });
    await L.setCarryover(db, keyring, {
      householdId: H,
      taxYear: 2041,
      owner: "spouse",
      shortTerm: 300,
      longTerm: 100,
      filingStatusAtOrigin: "mfs",
      carrySource: "prior_return",
    });

    const ask = (filingStatus, owner) => L.carryoverFor(db, keyring, {
      householdId: H,
      taxYear: 2041,
      filingStatus,
      ...(owner === undefined ? {} : { owner }),
    });

    // A separate-shaped return gets the named owner's own figures, never the two added up.
    const taxpayerOwn = await ask("single", "taxpayer");
    assert.ok(!taxpayerOwn.blocked, "the taxpayer's own record needs no review");
    assert.equal(taxpayerOwn.shortTerm, 500, "only the taxpayer's short-term figure");
    assert.equal(taxpayerOwn.longTerm, 200, "only the taxpayer's long-term figure");

    const spouseOwn = await ask("single", "spouse");
    assert.ok(!spouseOwn.blocked, "the spouse's own record needs no review");
    assert.equal(spouseOwn.shortTerm, 300, "only the spouse's short-term figure");
    assert.equal(spouseOwn.longTerm, 100, "only the spouse's long-term figure");

    // Two owners and nobody saying whose: a review, never a total.
    for (const asked of ["single", "hoh", "qw", "mfs"]) {
      const unnamed = await ask(asked);
      assert.equal(unnamed.blocked, true, `${asked} with two owners and no owner named needs review`);
      assert.equal(unnamed.needsReview, "carryover split needs review");
      assert.equal("shortTerm" in unnamed, false, `${asked} offers no numbers`);
      assert.equal("longTerm" in unnamed, false, `${asked} offers no numbers`);
    }

    // One joint return built out of the two separate ones still adds both owners up.
    const added = await ask("mfj");
    assert.ok(!added.blocked, "two separate carryovers add up on a joint return");
    assert.equal(added.shortTerm, 800, "the short-term losses add up");
    assert.equal(added.longTerm, 300, "the long-term losses add up");
  });

  it("test_migration_already_done_removes_its_backup", async () => {
    const dir = scratchDir("already-done-backup");
    const path = join(dir, "tax.db");
    const backupDir = join(dir, "backups");
    const db = await openDb(path);
    const keyring = await getKeyring(db, { key: KEY });

    await insertReturn(db, keyring, {
      id: "tr-already-done",
      data: mk({ year: 2025, fs: "single", wages: 41000, capitalGains: [gain()] }),
    });

    const moment = new Date(2026, 10, 19, 13, 0, 0);
    const lines = [];
    const run = await L.migrateLedger(db, keyring, {
      log: (line) => lines.push(String(line)),
      now: moment,
      backupDir,
      // Runs between the safety backup and the write transaction: another start has already
      // sealed the done marker when the transaction looks.
      afterBackup: async () => {
        await db.execute({
          sql: "CREATE TABLE IF NOT EXISTS tax_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
          args: [],
        });
        await db.execute({
          sql: "INSERT OR REPLACE INTO tax_meta (key, value) VALUES (?, ?)",
          args: [MARKER, keyring.seal(moment.toISOString(), aadFor("tax_meta", MARKER, MARKER))],
        });
      },
    });

    assert.equal(run.alreadyDone, true, "the run found the work already done");
    assert.deepEqual(backupsIn(backupDir), [], "the backup this run made was removed again");

    const said = lines.join("\n");
    const removalLine = lines.find((line) => /backup/i.test(line)
      && /remov|delet|dropp/i.test(line)
      && !/written to/i.test(line));
    assert.ok(removalLine, `the log says the backup just made was removed: ${said}`);
    assert.match(said, /already|done/i, `the log says the work was already done: ${said}`);
  });

  it("test_migration_missing_amounts_flagged", async () => {
    const db = await openDb(freshPath("missing-amounts"));
    const keyring = await getKeyring(db, { key: KEY });

    // Three legacy rows: one with no proceeds, one with no basis, one with both.
    const noProceeds = {
      description: "Sample sale with no proceeds",
      dateSold: "2024-02-02",
      costBasis: 500.25,
      isLongTerm: true,
    };
    const noBasis = {
      description: "Sample sale with no basis",
      dateSold: "2024-03-03",
      proceeds: 700.5,
      isLongTerm: true,
    };
    const complete = {
      description: "Sample sale with both figures",
      dateSold: "2024-04-04",
      proceeds: 900.5,
      costBasis: 800.25,
    };
    await insertReturn(db, keyring, {
      id: "tr-missing",
      data: mk({ year: 2024, fs: "single", wages: 60000, capitalGains: [noProceeds, noBasis, complete] }),
    });

    const run = await L.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);

    const rows = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(rows.length, 3);
    const byIndex = new Map(rows.map((row) => [String(row.sourceRowId), row]));

    // No proceeds: the record says so, and no zero stands in for the figure.
    const missingProceeds = byIndex.get("0");
    assert.ok(missingProceeds, "the first legacy row is in the ledger");
    assert.equal(missingProceeds.proceeds, null, "a missing proceeds figure is null, not a zero");
    assert.notEqual(missingProceeds.proceeds, 0, "a missing proceeds figure is never zero");
    assert.ok(
      reviewFlags(missingProceeds).includes("proceeds_missing"),
      `the record is flagged for review: ${JSON.stringify(missingProceeds.needsReview)}`,
    );

    // No basis: the needs-basis flag, and no cost basis key at all.
    const missingBasis = byIndex.get("1");
    assert.ok(missingBasis, "the second legacy row is in the ledger");
    assert.equal(missingBasis.needsBasis, true, "the record says the basis is not known");
    assert.equal("costBasis" in missingBasis, false, "no cost basis key at all");
    assert.equal(missingBasis.proceeds, 700.5);

    // Both figures there: nothing to flag.
    const whole = byIndex.get("2");
    assert.ok(whole, "the third legacy row is in the ledger");
    assert.equal(whole.proceeds, 900.5);
    assert.equal(whole.costBasis, 800.25);
    assert.deepEqual(reviewFlags(whole), [], "nothing is flagged");
    assert.ok(!whole.needsBasis, "no needs-basis flag");
  });

  it("test_legacy_rows_stale", async () => {
    const db = await openDb(freshPath("stale"));
    const keyring = await getKeyring(db, { key: KEY });

    await insertReturn(db, keyring, {
      id: "tr-stale",
      data: mk({ year: 2024, fs: "single", wages: 40000, capitalGains: [gain()] }),
    });
    const run = await L.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);

    // A record entered in this ledger, which is not a migrated one.
    const written = await L.upsertRecord(db, keyring, "dispositions", {
      householdId: S.DEFAULT_HOUSEHOLD,
      source: "manual-entry",
      sourceRowId: "disp-entered-here",
      taxYear: 2024,
      disposedAt: "2024-09-09",
      proceeds: 300.5,
      box: "A",
    });
    assert.equal(written.created, true);

    // A migrated row is stale: it is a copy of a form's own row, kept for reference.
    const all = await L.listRecords(db, keyring, "dispositions", { householdId: S.DEFAULT_HOUSEHOLD });
    assert.equal(all.length, 2);
    const migrated = all.find((row) => row.id !== written.id);
    const entered = all.find((row) => row.id === written.id);
    assert.equal(migrated.stale_source, true, "a migrated legacy row is stale");
    assert.ok(!entered.stale_source, "a record entered here is not stale");

    // The default listing keeps them, and a listing that asks for live rows only drops them.
    assert.equal(all.some((row) => row.id === migrated.id), true, "the default listing keeps a stale row");
    const live = await L.listRecords(db, keyring, "dispositions", {
      householdId: S.DEFAULT_HOUSEHOLD,
      excludeStale: true,
    });
    assert.deepEqual(live.map((row) => row.id), [written.id], "only the live record is listed");
    assert.equal(live.some((row) => row.id === migrated.id), false, "the stale row is left out");
  });

  it("test_disposition_transfer_optional_fields", async () => {
    const DISP = { disposedAt: "2025-05-05", proceeds: 1000.5, box: "A" };
    const REJECT = (err) => err instanceof S.LedgerValidationError && isPlainMessage(err.message);

    // Every optional field a sale can carry is accepted, one at a time.
    const accepted = [
      { matchedLots: [{ lotId: "a", units: 1.5 }] },
      { idMethod: "fifo" },
      { idMethod: "specific" },
      { idMethod: "standing_order" },
      { type: "sale" },
      { type: "crypto_to_crypto" },
      { type: "spend" },
      { type: "fee_payment" },
      { type: "stablecoin_redemption" },
      { fees: 0 },
      { fees: 12.5 },
      { reportedForm: "1099-B" },
      { reportedForm: "1099-DA" },
      { reportedForm: "none" },
      { reportedBasis: 800.25 },
      { adjustments: [{ code: "W", amount: -10 }] },
    ];
    for (const box of S.DISPOSITION_BOXES) accepted.push({ box });
    for (const extra of accepted) {
      assert.doesNotThrow(
        () => S.validateRecord("dispositions", { ...DISP, ...extra }),
        `accepted: ${JSON.stringify(extra)}`,
      );
    }

    // None of them at all is still a whole record.
    const bare = S.validateRecord("dispositions", DISP);
    assert.equal(bare.proceeds, 1000.5);
    assert.equal(bare.box, "A");

    // The values that are kept come back as they were given.
    const kept = S.validateRecord("dispositions", {
      ...DISP,
      matchedLots: [{ lotId: "a", units: 1.5 }],
      idMethod: "specific",
      type: "crypto_to_crypto",
      fees: 4.25,
      reportedForm: "1099-DA",
      reportedBasis: 800.25,
      adjustments: [{ code: "W", amount: -10 }],
    });
    assert.deepEqual(kept.matchedLots, [{ lotId: "a", units: 1.5 }]);
    assert.equal(kept.idMethod, "specific");
    assert.equal(kept.type, "crypto_to_crypto");
    assert.equal(kept.fees, 4.25);
    assert.equal(kept.reportedForm, "1099-DA");
    assert.equal(kept.reportedBasis, 800.25);
    assert.deepEqual(kept.adjustments, [{ code: "W", amount: -10 }]);

    // And the values this ledger does not keep are refused in plain words.
    const refused = [
      { idMethod: "average_cost" },
      { type: "gift" },
      { fees: -1 },
      { reportedForm: "1099-NEC" },
      { matchedLots: [{ lotId: "a", units: 0 }] },
      { matchedLots: [{ lotId: "a", units: -1.5 }] },
      { matchedLots: [{ units: 1.5 }] },
      { matchedLots: [{ lotId: "", units: 1.5 }] },
      { adjustments: [{ amount: -10 }] },
      { adjustments: [{ code: "W", amount: "-10" }] },
    ];
    for (const extra of refused) {
      assert.throws(
        () => S.validateRecord("dispositions", { ...DISP, ...extra }),
        REJECT,
        `refused: ${JSON.stringify(extra)}`,
      );
    }

    // A transfer: units, the two accounts and the date it moved are the record; the lots,
    // the basis and the acquisition date are optional.
    const TRANSFER = {
      fromAccountId: "acct-sample-1",
      toAccountId: "acct-sample-2",
      asset: "SMPLQ",
      units: 2.5,
      transferredAt: "2025-02-02",
    };
    assert.doesNotThrow(() => S.validateRecord("transfers", TRANSFER), "the bare transfer is whole");
    for (const extra of [
      { lotIds: ["lot-a", "lot-b"] },
      { basis: 0 },
      { basis: 150.25 },
      { acquiredAt: "2024-01-02" },
    ]) {
      assert.doesNotThrow(
        () => S.validateRecord("transfers", { ...TRANSFER, ...extra }),
        `accepted: ${JSON.stringify(extra)}`,
      );
    }
    const keptTransfer = S.validateRecord("transfers", {
      ...TRANSFER,
      lotIds: ["lot-a", "lot-b"],
      basis: 150.25,
      acquiredAt: "2024-01-02",
    });
    assert.deepEqual(keptTransfer.lotIds, ["lot-a", "lot-b"]);
    assert.equal(keptTransfer.basis, 150.25);
    assert.equal(keptTransfer.acquiredAt, "2024-01-02");

    for (const extra of [
      { lotIds: ["lot-a", ""] },
      { lotIds: [""] },
      { lotIds: ["lot-a", 5] },
      { basis: -1 },
      { acquiredAt: "02/02/2024" },
      { acquiredAt: "2024-02-30" },
      { fromAccountId: "" },
      { toAccountId: "" },
      { units: 0 },
      { asset: "" },
    ]) {
      assert.throws(
        () => S.validateRecord("transfers", { ...TRANSFER, ...extra }),
        REJECT,
        `refused: ${JSON.stringify(extra)}`,
      );
    }
  });

  it("test_missing_digest_is_unknown", async () => {
    // A result stored before the ledger existed carries no digest: nobody can say whether
    // it is out of date, so the answer is neither yes nor no.
    assert.equal(L.recalculateNeeded({}, "abc123"), "unknown", "a result with no digest is unknown");
    assert.equal(L.recalculateNeeded({ totalTax: 100.5 }, "abc123"), "unknown");

    const digest = "a".repeat(64);
    assert.equal(L.recalculateNeeded({ ledgerDigest: digest }, digest), false, "the same digest is not stale");
    assert.equal(L.recalculateNeeded({ ledgerDigest: digest }, "b".repeat(64)), true, "another digest is stale");

    // No stored result at all, and no digest in it either.
    assert.equal(L.recalculateNeeded(null, digest), "unknown");
    assert.equal(L.recalculateNeeded(undefined, digest), "unknown");
  });

  it("test_hmac_input_and_verify", async () => {
    const db = await freshDb("hmac");
    const keyring = await getKeyring(db, { key: KEY });

    const written = await L.upsertRecord(db, keyring, "dispositions", {
      householdId: "hmac-household",
      source: "csv-import",
      sourceRowId: "row-1",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 100.5,
      box: "A",
    });
    assert.equal(written.created, true);

    // The index value is the HMAC of the kind, the source and the row id together, so the
    // same row id under another source or another kind is another record.
    const expectedKey = keyring.hmac("dispositions\u0000csv-import\u0000row-1");
    const rawDisp = (await db.execute({
      sql: `SELECT row_key FROM ${S.TABLE_OF.dispositions} WHERE id = ?`,
      args: [written.id],
    })).rows[0];
    assert.equal(String(rawDisp.row_key), expectedKey, "the row key names the kind, the source and the row id");

    const account = await L.upsertRecord(db, keyring, "accounts", {
      householdId: "hmac-household",
      source: "csv-import",
      sourceRowId: "row-1",
      taxYear: null,
      name: "Sample Account",
      accountType: "taxable",
      owner: "taxpayer",
    });
    assert.equal(account.created, true, "another kind with the same source and row id is another record");
    assert.notEqual(account.id, written.id);
    const rawAccount = (await db.execute({
      sql: `SELECT row_key FROM ${S.TABLE_OF.accounts} WHERE id = ?`,
      args: [account.id],
    })).rows[0];
    assert.equal(
      String(rawAccount.row_key),
      keyring.hmac("accounts\u0000csv-import\u0000row-1"),
      "the kind is part of the row key",
    );

    // A row key that is not the one its own row implies is damage, not a record.
    await db.execute({
      sql: `UPDATE ${S.TABLE_OF.dispositions} SET row_key = 'x' WHERE id = ?`,
      args: [written.id],
    });
    await assert.rejects(
      () => L.getRecord(db, keyring, "dispositions", written.id),
      /damaged/i,
      "a row key that does not match its row is damage",
    );
    await assert.rejects(
      () => L.listRecords(db, keyring, "dispositions", { householdId: "hmac-household" }),
      /damaged/i,
    );

    // The rows the migration moves use the same rule, with the dispositions kind.
    const legacyDb = await openDb(freshPath("hmac-legacy"));
    const legacyKeyring = await getKeyring(legacyDb, { key: KEY });
    await insertReturn(legacyDb, legacyKeyring, {
      id: "tr-hmac",
      data: mk({ year: 2024, fs: "single", wages: 20000, capitalGains: [gain()] }),
    });
    const run = await L.migrateLedger(legacyDb, legacyKeyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);
    const migrated = await L.listRecords(legacyDb, legacyKeyring, "dispositions", {
      householdId: S.DEFAULT_HOUSEHOLD,
    });
    assert.equal(migrated.length, 1);
    const rawMigrated = (await legacyDb.execute({
      sql: `SELECT row_key FROM ${S.TABLE_OF.dispositions} WHERE id = ?`,
      args: [migrated[0].id],
    })).rows[0];
    assert.equal(
      String(rawMigrated.row_key),
      legacyKeyring.hmac("dispositions\u0000legacy-return:tr-hmac\u00000"),
      "a migrated row is keyed the same way",
    );
  });

  it("test_list_year_range_keeps_unscoped_kinds", async () => {
    const db = await freshDb("year-range");
    const keyring = await getKeyring(db, { key: KEY });
    const H = "range-household";

    const account = await L.upsertRecord(db, keyring, "accounts", {
      householdId: H,
      source: "manual-entry",
      sourceRowId: "acct-range",
      name: "Sample Range Account",
      accountType: "taxable",
      owner: "taxpayer",
    });
    const lot = await L.upsertRecord(db, keyring, "lots", {
      householdId: H,
      source: "csv-import",
      sourceRowId: "lot-range",
      accountId: account.id,
      asset: "SMPLQ",
      assetClass: "stock",
      units: 10.5,
      acquiredAt: "2022-01-02",
      cost: 500.25,
      acquisitionType: "buy",
    });
    for (const year of [2023, 2024, 2025]) {
      await L.upsertRecord(db, keyring, "dispositions", {
        householdId: H,
        source: "csv-import",
        sourceRowId: `disp-${year}`,
        taxYear: year,
        disposedAt: `${year}-06-01`,
        proceeds: 100.5 + (year - 2023),
        box: "A",
      });
    }

    // An account and a lot belong to every year, so a range keeps both.
    const range = { householdId: H, fromYear: 2024, toYear: 2025 };
    const accounts = await L.listRecords(db, keyring, "accounts", range);
    assert.equal(accounts.length, 1, "an account belongs to every year");
    assert.equal(accounts[0].id, account.id);
    const lots = await L.listRecords(db, keyring, "lots", range);
    assert.equal(lots.length, 1, "a lot belongs to every year");
    assert.equal(lots[0].id, lot.id);

    // A kind with a year of its own is narrowed, both ends included.
    const dispositions = await L.listRecords(db, keyring, "dispositions", range);
    assert.deepEqual(dispositions.map((row) => row.taxYear).sort(), [2024, 2025]);
    assert.equal(dispositions.length, 2, "the 2023 row is outside the range");

    // One year asked for on its own still narrows to that year.
    const exact = await L.listRecords(db, keyring, "dispositions", { householdId: H, taxYear: 2024 });
    assert.equal(exact.length, 1);
    assert.equal(exact[0].taxYear, 2024);
    assert.equal(String(exact[0].sourceRowId), "disp-2024");
  });

  it("test_backup_fallback_private_and_cleanup", async () => {
    const dir = scratchDir("backup");
    const databasePath = join(dir, "tax.db");

    /** A database stand-in: it refuses an ATTACH of the copy target when told to, and
     * otherwise "writes" the copy, and names a file on disk for the database itself. */
    function fakeDb({ refuse }) {
      const calls = { vacuum: 0 };  // counts ATTACH DATABASE calls: the copy's target
      return {
        calls,
        async execute(arg) {
          const sql = typeof arg === "string" ? arg : String(arg?.sql ?? "");
          if (/database_list/i.test(sql)) {
            return { rows: [{ name: "main", file: databasePath }], rowsAffected: 0 };
          }
          if (/ATTACH\s+DATABASE/i.test(sql)) {
            calls.vacuum++;
            if (refuse(calls.vacuum)) throw new Error("synthetic refusal of the copy target");
            const target = String(arg?.args?.[0] ?? "");
            writeFileSync(target, "synthetic backup bytes");
            return { rows: [], rowsAffected: 0 };
          }
          return { rows: [], rowsAffected: 0 };
        },
      };
    }

    // What lands is owner-only.
    const retriedDir = join(dir, "backups-retried");
    const retried = fakeDb({ refuse: () => false });
    const target = await L.backupDatabase(retried, {
      now: new Date(2026, 10, 19, 12, 0, 0),
      backupDir: retriedDir,
    });
    assert.match(
      basename(target),
      /^tax\.db\.pre-ledger-\d{8}-\d{6}(-\d+)?\.bak$/,
      "the copy is named for the database and the moment it was made",
    );
    assert.ok(retried.calls.vacuum >= 1, "the copy was made through the tax-tables-only path");
    assert.equal(statSync(target).mode & 0o777, 0o600, "only the owner may read the backup");

    // Every attempt refused: the call reports it and leaves no half-written backup behind.
    const failedDir = join(dir, "backups-failed");
    const always = fakeDb({ refuse: () => true });
    await assert.rejects(
      () => L.backupDatabase(always, { now: new Date(2026, 10, 19, 12, 0, 1), backupDir: failedDir }),
      (err) => err instanceof Error && isPlainMessage(err.message),
      "a copy that could not be made is an error with a plain message",
    );
    assert.ok(always.calls.vacuum >= 1, "the copy was tried");
    assert.deepEqual(backupsIn(failedDir), [], "no .bak file is left in the folder");
  });

  it("test_rev_proc_allocation_fields", async () => {
    const BASE = { name: "Sample Wallet Account", accountType: "taxable", owner: "taxpayer" };

    // The two allocation fields an account may carry.
    const withFields = S.validateRecord("accounts", {
      ...BASE,
      allocationDate: "2025-01-15",
      allocationRecordLocation: "Sample allocation record, page 4",
    });
    assert.equal(withFields.allocationDate, "2025-01-15");
    assert.equal(withFields.allocationRecordLocation, "Sample allocation record, page 4");

    // Both are optional.
    const bare = S.validateRecord("accounts", BASE);
    assert.equal(bare.allocationDate ?? null, null);
    assert.equal(bare.allocationRecordLocation ?? null, null);

    // A date that is not a real calendar date written as YYYY-MM-DD is refused.
    for (const bad of ["15/01/2025", "2025-02-30", "2025-1-5", 20250115, ""]) {
      assert.throws(
        () => S.validateRecord("accounts", { ...BASE, allocationDate: bad }),
        (err) => err instanceof S.LedgerValidationError && isPlainMessage(err.message),
        `allocation date refused: ${JSON.stringify(bad)}`,
      );
    }
    // So is a location that is not words.
    for (const bad of ["", "   ", 12]) {
      assert.throws(
        () => S.validateRecord("accounts", { ...BASE, allocationRecordLocation: bad }),
        (err) => err instanceof S.LedgerValidationError && isPlainMessage(err.message),
        `allocation record location refused: ${JSON.stringify(bad)}`,
      );
    }

    // The per-account allocation method is unchanged.
    for (const method of ["unspecified", "specific_unit", "global_allocation"]) {
      assert.equal(
        S.validateRecord("accounts", { ...BASE, revProc202428Method: method }).revProc202428Method,
        method,
        `${method} is accepted`,
      );
    }
    for (const bad of ["average_cost", "specific-unit", "FIFO", ""]) {
      assert.throws(
        () => S.validateRecord("accounts", { ...BASE, revProc202428Method: bad }),
        (err) => err instanceof S.LedgerValidationError && isPlainMessage(err.message),
        `allocation method refused: ${JSON.stringify(bad)}`,
      );
    }
  });

  it("test_filed_year_warning", async () => {
    const db = await freshDb("filed-warning");
    const keyring = await getKeyring(db, { key: KEY });

    // The migration first, so the return table has the household column a live install has.
    const run = await L.migrateLedger(db, keyring, { log: () => {} });
    assert.equal(run.alreadyDone, false);

    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac, household_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [
        "tr-filed-2025",
        2025,
        "single",
        await sealJson(keyring, mk({ year: 2025, fs: "single", wages: 50000 }), aadFor("tax_returns", "data", "tr-filed-2025")),
        "filed",
        returnStatusMac(keyring, "tr-filed-2025", "filed"),
        S.DEFAULT_HOUSEHOLD,
      ],
    });

    // A sale dropped into a year whose return is already filed: the write says so.
    const intoFiledYear = await L.upsertRecord(db, keyring, "dispositions", {
      householdId: S.DEFAULT_HOUSEHOLD,
      source: "manual-entry",
      sourceRowId: "disp-filed-year",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 500.25,
      box: "A",
    });
    assert.ok(Array.isArray(intoFiledYear.warnings), "the write reports what the person has to know");
    assert.equal(intoFiledYear.warnings.length > 0, true, "a filed year gives a warning");
    assert.match(String(intoFiledYear.warnings[0]), /filed/i, "the warning says the year is filed");

    // A draft return for another year says nothing.
    await db.execute({
      sql: "INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac, household_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
      args: [
        "tr-draft-2026",
        2026,
        "single",
        await sealJson(keyring, mk({ year: 2026, fs: "single", wages: 52000 }), aadFor("tax_returns", "data", "tr-draft-2026")),
        "draft",
        returnStatusMac(keyring, "tr-draft-2026", "draft"),
        S.DEFAULT_HOUSEHOLD,
      ],
    });
    const intoDraftYear = await L.upsertRecord(db, keyring, "dispositions", {
      householdId: S.DEFAULT_HOUSEHOLD,
      source: "manual-entry",
      sourceRowId: "disp-draft-year",
      taxYear: 2026,
      disposedAt: "2026-03-04",
      proceeds: 600.25,
      box: "A",
    });
    assert.deepEqual(intoDraftYear.warnings ?? [], [], "a draft year gives no warning");
  });
});