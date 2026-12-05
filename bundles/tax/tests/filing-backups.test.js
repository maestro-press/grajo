#!/usr/bin/env node

/**
 * Crow Tax — marking a return filed, the freeze that puts on every writer, undo, and the
 * safety backups the ledger migration leaves behind.
 *
 * What these tests describe:
 *   - a return is marked filed by its own tool, and the moment is recorded;
 *   - while a return is filed, every tool that would write it refuses in plain words and
 *     leaves the stored columns byte-identical; purging stays allowed;
 *   - undoing "filed" needs a confirm, reopens the return, and is logged without any
 *     taxpayer detail;
 *   - marking a missing, purged or already-filed return is refused;
 *   - purging a return also removes the ledger rows the migration copied out of it;
 *   - a result stored before the ledger kept digests reads as "recalculate", not as fresh;
 *   - the migration's backup is listed, refuses a name that is not its own, and is only
 *     deleted when the person confirms;
 *   - the "you can delete the backup now" notice counts the days after a filed 2026 return;
 *   - a backup made before a passphrase change is reported as needing deletion;
 *   - a backup's own record names a key id, never anything derived from the passphrase;
 *   - the passphrase change itself warns about the backups the old passphrase sealed;
 *   - a purge that is not yet confirmed says a filed return's records are kept 3 years;
 *   - the panel's own routes do the same three things (mark filed, undo, delete a backup).
 *
 * Every value here is synthetic. No test looks inside the worktree for its data.
 *
 * Run: node --test tests/filing-backups.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { scryptSync } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

// The server reads the key when it seals a return, so any value is fine here.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
process.env.CROW_TAX_ENCRYPTION_KEY = KEY;
delete process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS;
delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-filing-backups-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so no test ever looks inside the worktree.

import { createTaxServer, reencryptToCurrentKey } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { aadFor, getKeyring, returnStatusMac, sealJson } from "../server/at-rest.js";
import { backupDatabase, migrateLedger } from "../server/ledger-db.js";
import { mk } from "./helpers/builders.js";
import { readStoredReturn, readStoredResult } from "./helpers/at-rest.js";

const opened = [];
after(() => {
  for (const db of opened) { try { db.close(); } catch { /* already closed */ } }
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

let counted = 0;

/** One scratch database file with the return tables, plus the client for it. */
async function scratchDb(name) {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `tax-${++counted}.db`);
  const db = createDbClient(path);
  opened.push(db);
  await initTaxTables(db);
  return { db, path };
}

/** One sealed return row written straight into the store, the way an earlier run of the
 * server left it — its status seal included, because a status (and the household it is sealed
 * with) read off a row nothing checked is refused. */
async function seedReturn(db, { id, data, status = "calculated", household = "default", version = 0 }) {
  const keyring = await getKeyring(db, { key: KEY });
  const columns = await db.execute("PRAGMA table_info(tax_returns)");
  const hasHousehold = columns.rows.some((column) => column.name === "household_id");
  await db.execute({
    sql: `INSERT INTO tax_returns (id, tax_year, filing_status, data, status, status_mac, status_v${hasHousehold ? ", household_id" : ""})
          VALUES (?, ?, ?, ?, ?, ?, ?${hasHousehold ? ", ?" : ""})`,
    args: [
      id,
      data.taxYear,
      data.filingStatus,
      await sealJson(keyring, data, aadFor("tax_returns", "data", id)),
      status,
      returnStatusMac(keyring, id, status, household, version),
      version,
      ...(hasHousehold ? [household] : []),
    ],
  });
}

async function callTool(server, toolName, params) {
  const tool = server._registeredTools[toolName];
  if (!tool) {
    throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
  }
  return tool.handler(params, {});
}

async function newReturn(server, overrides = {}) {
  const created = await callTool(server, "crow_tax_new_return", {
    tax_year: 2025,
    filing_status: "single",
    taxpayer_name: "A Sample",
    taxpayer_ssn: "000000000",
    ...overrides,
  });
  assert.ok(!created.isError, created.content[0].text);
  const match = created.content[0].text.match(/ID: (tr-\S+)/);
  assert.ok(match, created.content[0].text);
  return match[1];
}

async function addW2(server, id, wages) {
  const added = await callTool(server, "crow_tax_add_w2", {
    return_id: id,
    employer: "Sample Employer",
    wages,
    federal_withheld: 0,
    ss_wages: wages,
    ss_tax: 0,
    medicare_wages: wages,
    medicare_tax: 0,
  });
  assert.ok(!added.isError, added.content[0].text);
}

/** A mutating tool on a filed return has to refuse: either with isError and the plain
 * message, or by throwing it. */
async function assertFiledRefusal(promise, label) {
  let answer;
  try {
    answer = await promise;
  } catch (err) {
    assert.match(String(err.message), /marked filed/i, `${label}: ${err.message}`);
    assert.doesNotMatch(String(err.message), /\n\s+at\s/, `${label}: a plain message, not a stack trace`);
    return;
  }
  assert.equal(answer.isError, true, `${label}: ${answer?.content?.[0]?.text}`);
  assert.match(answer.content[0].text, /marked filed/i, `${label}: ${answer.content[0].text}`);
}

/** What a tool said, whether it answered or threw. */
async function textOf(promise) {
  try {
    const answer = await promise;
    return String(answer?.content?.[0]?.text ?? "");
  } catch (err) {
    return String(err?.message ?? "");
  }
}

/** One capital-gains row in the shape a saved return stores it. */
function gainRow(overrides = {}) {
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

async function returnRow(db, id) {
  const rows = (await db.execute({ sql: "SELECT * FROM tax_returns WHERE id = ?", args: [id] })).rows;
  return rows[0] ?? null;
}

describe("Crow Tax — filed returns and the pre-migration backups", () => {
  it("test_filed_freezes_every_writer", async () => {
    const { db, path } = await scratchDb("filed-writers");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const id = await newReturn(server, { tax_year: 2025 });
    await addW2(server, id, 60000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!marked.isError, marked.content[0].text);
    assert.equal((await returnRow(db, id)).status, "filed");

    const before = (await db.execute({
      sql: "SELECT data, result, status, updated_at FROM tax_returns WHERE id = ?",
      args: [id],
    })).rows[0];
    assert.equal(before.status, "filed");

    // Every tool that would write this return, called with the arguments it accepts.
    const writers = [
      ["add_w2", {
        return_id: id,
        employer: "Second Sample Employer",
        wages: 1000,
        federal_withheld: 0,
        ss_wages: 1000,
        ss_tax: 0,
        medicare_wages: 1000,
        medicare_tax: 0,
      }],
      ["add_1099", { return_id: id, type: "INT", payer: "Sample Bank", amount: 25.5 }],
      ["add_1098", { return_id: id, type: "E", amount: 500.25 }],
      ["add_deduction", { return_id: id, type: "charitable", amount: 100.5 }],
      ["add_dependent", {
        return_id: id,
        name: "Sample Child",
        ssn: "000000003",
        date_of_birth: "2015-04-01",
        relationship: "child",
        months_lived: 12,
        qualifies_ctc: true,
        qualifies_eitc: true,
      }],
      ["set_hsa", {
        return_id: id,
        coverage_type: "self",
        employer_contributions: 0,
        personal_contributions: 1000.25,
        distributions: 0,
        qualified_expenses: 0,
        distribution_code: 1,
        months_covered: 12,
        catch_up_55: false,
      }],
      ["set_self_employment", {
        return_id: id,
        business_name: "Sample Business",
        gross_receipts: 10000.5,
        cost_of_goods_sold: 0,
        expenses: {
          advertising: 0,
          carAndTruck: 0,
          commissions: 0,
          insurance: 0,
          legalAndProfessional: 0,
          officeExpense: 0,
          rentOrLease: 0,
          supplies: 0,
          utilities: 0,
          other: 0,
        },
        home_office_deduction: 0,
      }],
      ["set_capital_gains", {
        return_id: id,
        transactions: [{
          description: "Sample Asset",
          date_sold: "2025-03-04",
          proceeds: 500.25,
          cost_basis: 400.5,
          is_long_term: true,
        }],
      }],
      ["add_education_credit", {
        return_id: id,
        student_name: "Sample Student",
        institution: "Sample College",
        tuition_paid: 4000.5,
        scholarships: 0,
        is_graduate: false,
        is_half_time: true,
        years_claimed_aotc: 0,
      }],
      ["set_special", { return_id: id, over_65_taxpayer: false, blind_taxpayer: false }],
      ["set_schedule_1a", { return_id: id, tips_qualified_occupation: true, tips: 100.5 }],
      ["calculate", { return_id: id }],
      ["generate_pdfs", { return_id: id }],
    ];
    // prepare_from_documents always makes a new return of its own, so it has no existing
    // return to overwrite and nothing to freeze.
    for (const [tool, params] of writers) {
      await assertFiledRefusal(callTool(server, `crow_tax_${tool}`, params), tool);
    }

    // Nothing was written: the sealed columns and the status are byte-identical.
    const afterWrites = (await db.execute({
      sql: "SELECT data, result, status, updated_at FROM tax_returns WHERE id = ?",
      args: [id],
    })).rows[0];
    assert.equal(afterWrites.data, before.data, "the data column is untouched");
    assert.equal(afterWrites.result, before.result, "the result column is untouched");
    assert.equal(afterWrites.status, "filed", "the status is untouched");
    assert.equal(afterWrites.updated_at, before.updated_at, "nothing about the row was written");

    // Purging after filing is still the person's own call, and still works.
    const purged = await callTool(server, "crow_tax_purge_return", { return_id: id, confirm: true });
    assert.ok(!purged.isError, purged.content[0].text);
    assert.equal(await returnRow(db, id), null, "the filed return is gone after a confirmed purge");
  });

  it("test_undo_mark_filed", async () => {
    const { db, path } = await scratchDb("undo-mark-filed");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);
    const F = await import("../server/filing.js");

    const id = await newReturn(server, { tax_year: 2025 });
    await addW2(server, id, 45000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!marked.isError, marked.content[0].text);
    assert.equal((await returnRow(db, id)).status, "filed");

    // Without a confirm, nothing moves and the answer asks for one.
    const asked = await textOf(callTool(server, "crow_tax_undo_mark_filed", { return_id: id, confirm: false }));
    assert.match(asked, /confirm/i, `the answer asks for a confirm: ${asked}`);
    const stillFiled = await returnRow(db, id);
    assert.equal(stillFiled.status, "filed", "nothing was reopened without the confirm");
    assert.ok(stillFiled.filed_at, "the filed moment is still there");

    // With it, the return is open again: a stored result makes it "calculated".
    const undone = await textOf(callTool(server, "crow_tax_undo_mark_filed", { return_id: id, confirm: true }));
    const reopened = await returnRow(db, id);
    assert.equal(reopened.status, "calculated", `a return with a stored result reopens as calculated: ${undone}`);
    assert.equal(reopened.filed_at ?? null, null, "the filed moment is cleared");

    // And it saves again.
    await addW2(server, id, 500);
    const saved = await readStoredReturn(db, id);
    assert.equal(saved.w2s.length, 2, "a reopened return accepts writes again");

    // The log says what happened, and nothing about the taxpayer.
    const log = await F.readFilingLog(db, id);
    assert.equal(log.length, 2, `one row per action: ${JSON.stringify(log)}`);
    assert.deepEqual(log.map((row) => row.action), ["mark_filed", "undo_mark_filed"], "oldest first");
    for (const row of log) {
      assert.deepEqual(Object.keys(row).sort(), ["action", "return_id", "ts"], "a log row is ts, return_id, action only");
      assert.equal(String(row.return_id), id);
      assert.ok(String(row.ts).length > 0, "each row carries when it happened");
    }
    const serialized = JSON.stringify(log);
    assert.equal(serialized.includes("A Sample"), false, "no taxpayer name in the log");
    assert.equal(serialized.includes("000000000"), false, "no taxpayer SSN in the log");
  });

  it("test_mark_filed_rejects", async () => {
    const { db, path } = await scratchDb("mark-filed-rejects");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    // A return that is not there at all.
    const missing = await textOf(callTool(server, "crow_tax_mark_filed", { return_id: "tr-not-here" }));
    assert.match(missing, /not found|no return|nothing|cannot/i, `a missing return is refused plainly: ${missing}`);

    // A return whose row is still marked purged.
    await seedReturn(db, { id: "tr-purged-row", data: mk({ wages: 1000 }), status: "purged" });
    const purged = await textOf(callTool(server, "crow_tax_mark_filed", { return_id: "tr-purged-row" }));
    assert.match(purged, /purged|not found|no return|no longer|nothing|cannot/i, `a purged return is refused plainly: ${purged}`);
    assert.equal((await returnRow(db, "tr-purged-row")).status, "purged", "a purged return stays purged");

    // A return that was purged through the tool: its row is gone, so it is missing.
    const gone = await newReturn(server, { tax_year: 2024 });
    const purge = await callTool(server, "crow_tax_purge_return", { return_id: gone, confirm: true });
    assert.ok(!purge.isError, purge.content[0].text);
    const afterPurge = await textOf(callTool(server, "crow_tax_mark_filed", { return_id: gone }));
    assert.match(afterPurge, /not found|no return|nothing|cannot/i, `a purged return cannot be marked filed: ${afterPurge}`);

    // A return already marked filed says so, and stays exactly as it was.
    const id = await newReturn(server, { tax_year: 2023 });
    const first = await callTool(server, "crow_tax_mark_filed", { return_id: id });
    assert.ok(!first.isError, first.content[0].text);
    const firstRow = await returnRow(db, id);
    const again = await textOf(callTool(server, "crow_tax_mark_filed", { return_id: id }));
    assert.match(again, /already/i, `marking it twice says it is already filed: ${again}`);
    assert.equal((await returnRow(db, id)).filed_at, firstRow.filed_at, "the filed moment is not overwritten");
  });

  it("test_purge_removes_legacy_dispositions", async () => {
    const { db, path } = await scratchDb("purge-legacy");
    const keyring = await getKeyring(db, { key: KEY });

    // Two returns written before the ledger existed, each with capital gains.
    await seedReturn(db, { id: "tr-legacy-a", data: mk({ year: 2024, capitalGains: [gainRow(), gainRow({ description: "Second Sample Asset", dateSold: "2024-05-06" })] }) });
    await seedReturn(db, { id: "tr-legacy-b", data: mk({ year: 2024, capitalGains: [gainRow({ description: "Third Sample Asset" })] }) });

    const run = await migrateLedger(db, keyring, {
      log: () => {},
      now: new Date(2026, 10, 19, 9, 0, 0),
      backupDir: join(ROOT, "purge-legacy-backups"),
    });
    assert.equal(run.alreadyDone, false);

    const rowsOf = async (id) => Number((await db.execute({
      sql: "SELECT COUNT(*) AS n FROM tax_dispositions WHERE source = ?",
      args: [`legacy-return:${id}`],
    })).rows[0].n);

    assert.equal(await rowsOf("tr-legacy-a"), 2, "the first return's rows are in the ledger");
    assert.equal(await rowsOf("tr-legacy-b"), 1, "the second return's row is in the ledger");

    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    // Without the confirm, nothing changes.
    const asked = await textOf(callTool(server, "crow_tax_purge_return", { return_id: "tr-legacy-a", confirm: false }));
    assert.match(asked, /confirm/i, asked);
    assert.equal(await rowsOf("tr-legacy-a"), 2, "an unconfirmed purge removes nothing");

    // With it, the return and the rows copied out of it go together.
    const purged = await callTool(server, "crow_tax_purge_return", { return_id: "tr-legacy-a", confirm: true });
    assert.ok(!purged.isError, purged.content[0].text);
    assert.equal(await returnRow(db, "tr-legacy-a"), null, "the return is gone");
    assert.equal(await rowsOf("tr-legacy-a"), 0, "the ledger rows copied out of it are gone");
    assert.equal(await rowsOf("tr-legacy-b"), 1, "another return's rows are untouched");
  });

  it("test_recalculate_unknown_in_loadReturn", async () => {
    const { db, path } = await scratchDb("recalculate-unknown");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);
    const keyring = await getKeyring(db, { key: KEY });

    const id = await newReturn(server, { tax_year: 2025 });
    await addW2(server, id, 60000);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!calculated.isError, calculated.content[0].text);

    // A result stored before the ledger kept digests: it carries no digest at all.
    const stored = await readStoredResult(db, id);
    assert.ok(stored, "the result was stored");
    delete stored.ledgerDigest;
    await db.execute({
      sql: "UPDATE tax_returns SET result = ? WHERE id = ?",
      args: [await sealJson(keyring, stored, aadFor("tax_returns", "result", id)), id],
    });

    const unknownText = [
      await textOf(callTool(server, "crow_tax_get_form", { return_id: id, form: "f1040" })),
      await textOf(callTool(server, "crow_tax_validate", { return_id: id })),
    ].join("\n");
    assert.match(unknownText, /recalculate/i, `a result with no digest says to recalculate: ${unknownText}`);

    // Calculating again stores the digest, and nothing is said about recalculating.
    const recounted = await callTool(server, "crow_tax_calculate", { return_id: id });
    assert.ok(!recounted.isError, recounted.content[0].text);
    const freshText = [
      await textOf(callTool(server, "crow_tax_get_form", { return_id: id, form: "f1040" })),
      await textOf(callTool(server, "crow_tax_validate", { return_id: id })),
    ].join("\n");
    assert.doesNotMatch(freshText, /recalculate|out of date|stale/i, `a fresh result says nothing about recalculating: ${freshText}`);
  });

  it("test_list_and_delete_backup", async () => {
    const { db, path } = await scratchDb("backups");
    const keyring = await getKeyring(db, { key: KEY });
    const B = await import("../server/backups.js");

    await seedReturn(db, { id: "tr-before-backup", data: mk({ wages: 50000 }) });
    const backupDir = join(ROOT, "backups-listed");
    const run = await migrateLedger(db, keyring, {
      log: () => {},
      now: new Date(2026, 10, 19, 9, 0, 0),
      backupDir,
    });
    assert.equal(run.alreadyDone, false);
    assert.ok(run.backupPath, "the migration wrote its safety backup");

    // A second .bak in the same folder that has no record of its own: its date comes from
    // the file itself.
    const secondPath = await backupDatabase(db, { backupDir, now: new Date(2027, 0, 2, 3, 4, 5) });
    // And one file that is not a backup of this database at all.
    writeFileSync(join(backupDir, "notes.txt"), "synthetic text, not a backup");

    let listed = await B.listBackups(db, keyring, { backupDir });
    assert.equal(listed.length, 2, `two backups: ${JSON.stringify(listed)}`);
    const moments = listed.map((entry) => Date.parse(entry.madeAt));
    assert.deepEqual(moments, [...moments].sort((a, b) => b - a), "newest first");
    const migrated = listed.find((entry) => entry.name === basename(run.backupPath));
    const recorded = listed.find((entry) => entry.name === basename(secondPath));
    assert.ok(migrated, "the migration's backup is listed");
    assert.ok(recorded, "the second backup is listed too");
    assert.equal("path" in migrated, false, "the listing carries names, never absolute paths");
    assert.match(migrated.madeAt, /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, `madeAt is an ISO moment: ${migrated.madeAt}`);
    assert.equal(migrated.madeAt, new Date(2026, 10, 19, 9, 0, 0).toISOString(), "the moment the migration recorded");
    assert.ok(migrated.sizeBytes > 0, "the entry says how big the file is");
    assert.equal(migrated.madeWithOldKey, false, "this backup was made with the key in use");
    assert.equal(Number.isNaN(Date.parse(recorded.madeAt)), false, "a backup with no record dates from the file itself");

    // Listing twice deletes nothing.
    listed = await B.listBackups(db, keyring, { backupDir });
    assert.equal(listed.length, 2, "listing a second time changes nothing");
    for (const entry of listed) assert.ok(existsSync(join(backupDir, entry.name)), `${entry.name} is still there`);

    // A delete without the confirm says so and leaves the file.
    const noConfirm = await B.deleteBackup(db, { backupDir, name: recorded.name, confirm: false });
    assert.equal(noConfirm.ok, false, "a delete without confirm is refused");
    assert.match(String(noConfirm.message), /confirm/i, String(noConfirm.message));
    assert.ok(existsSync(join(backupDir, recorded.name)), "the file stays");

    // A name that is not a backup of this database is refused, however it is written.
    for (const bad of ["../x.bak", "other.bak", "..", join("sub", "x.bak"), "", "notes.txt"]) {
      const refused = await B.deleteBackup(db, { backupDir, name: bad, confirm: true });
      assert.equal(refused.ok, false, `refused: ${JSON.stringify(bad)}`);
    }
    assert.ok(existsSync(join(backupDir, recorded.name)), "a refused name deletes nothing");
    assert.ok(existsSync(join(backupDir, "notes.txt")), "a file that is not a backup is never deleted");
    assert.equal(
      (await db.execute({ sql: "SELECT COUNT(*) AS n FROM tax_meta WHERE key = ?", args: [`backup:${migrated.name}`] })).rows[0].n,
      1,
      "the migration's backup record is still there",
    );

    // With the confirm, that one file goes — and only that one.
    const deleted = await B.deleteBackup(db, { backupDir, name: recorded.name, confirm: true });
    assert.equal(deleted.ok, true, String(deleted.message));
    assert.equal(existsSync(join(backupDir, recorded.name)), false, "the file is gone");
    assert.ok(existsSync(join(backupDir, migrated.name)), "the other backup is still there");
    assert.equal((await B.listBackups(db, keyring, { backupDir })).length, 1);

    // The same two things through the tools, on the database the server runs on.
    const savedBackupDir = process.env.CROW_TAX_LEDGER_BACKUP_DIR;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = backupDir;
    let server;
    try {
      server = createTaxServer(path);
      assert.equal(await server.ledgerReady, true);

      const toolList = await textOf(callTool(server, "crow_tax_list_backups", {}));
      assert.ok(toolList.includes(migrated.name), `the tool lists the backup: ${toolList}`);
      assert.ok(existsSync(join(backupDir, migrated.name)), "listing through the tool deletes nothing");

      const toolNoConfirm = await textOf(callTool(server, "crow_tax_delete_backup", { name: migrated.name, confirm: false }));
      assert.match(toolNoConfirm, /confirm/i, toolNoConfirm);
      assert.ok(existsSync(join(backupDir, migrated.name)), "a delete without confirm deletes nothing");

      const toolDeleted = await textOf(callTool(server, "crow_tax_delete_backup", { name: migrated.name, confirm: true }));
      assert.equal(existsSync(join(backupDir, migrated.name)), false, `the tool deleted the file: ${toolDeleted}`);
      assert.equal(
        (await db.execute({ sql: "SELECT COUNT(*) AS n FROM tax_meta WHERE key = ?", args: [`backup:${migrated.name}`] })).rows[0].n,
        0,
        "its record went with it",
      );
    } finally {
      if (savedBackupDir === undefined) delete process.env.CROW_TAX_LEDGER_BACKUP_DIR;
      else process.env.CROW_TAX_LEDGER_BACKUP_DIR = savedBackupDir;
    }
  });

  it("test_backup_notice_dates", async () => {
    const B = await import("../server/backups.js");
    const today = (day) => new Date(`${day}T12:00:00Z`);
    const filed = (extra = {}) => ({ tax_year: 2026, status: "filed", ...extra });
    const ask = (returns, day, backupCount) => B.backupNotice({ returns, today: today(day), backupCount });

    // A filed 2026 return: the backup may go the day the season has passed.
    assert.equal(ask([filed()], "2027-04-15", 1).show, false, "the due date itself is not yet past");
    assert.equal(ask([filed()], "2027-04-16", 1).show, true, "the day after the due date it may go");
    const shown = ask([filed()], "2027-04-16", 1);
    assert.equal(typeof shown.message, "string");
    assert.match(shown.message, /delete/i, `the message says what may be done: ${shown.message}`);
    assert.match(shown.message, /backup/i, `the message says what it is about: ${shown.message}`);

    // An extension moves the day.
    assert.equal(ask([filed({ extension_filed: true })], "2027-04-16", 1).show, false, "an extension moves the date");
    assert.equal(ask([filed({ extension_filed: 1 })], "2027-10-15", 1).show, false, "the extension date itself is not past");
    assert.equal(ask([filed({ extension_filed: true })], "2027-10-16", 1).show, true, "the day after the extension");

    // Nothing to say for a return that is not filed, for another year, or with no backup.
    assert.equal(ask([{ tax_year: 2026, status: "calculated" }], "2027-06-01", 1).show, false, "a return that is not filed says nothing");
    assert.equal(ask([{ tax_year: 2025, status: "filed" }], "2027-06-01", 1).show, false, "only a 2026 return counts");
    assert.equal(ask([filed()], "2027-06-01", 0).show, false, "with no backup there is nothing to delete");
  });

  it("test_rotation_notice", async () => {
    const { db } = await scratchDb("rotation");
    const B = await import("../server/backups.js");
    const keyringA = await getKeyring(db, { key: KEY });

    await seedReturn(db, { id: "tr-rotation", data: mk({ wages: 30000 }) });
    const backupDir = join(ROOT, "rotation-backups");
    const run = await migrateLedger(db, keyringA, {
      log: () => {},
      now: new Date(2026, 10, 19, 9, 0, 0),
      backupDir,
    });
    assert.ok(run.backupPath, "the migration wrote its safety backup");

    // The backup was made with the passphrase in use, so nothing is said.
    let listed = await B.listBackups(db, keyringA, { backupDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].madeWithOldKey, false, "made with the key in use");
    assert.equal(B.rotationNotice(listed).show, false, "nothing to say about a change of passphrase");

    // The passphrase changed: a keyring that opens the database with the new passphrase and
    // knows the old one names the backups the old one made.
    const keyringB = await getKeyring(db, { key: "test-key-bbbbbbbbbbbbbbbb", previous: KEY });
    listed = await B.listBackups(db, keyringB, { backupDir });
    assert.equal(listed[0].madeWithOldKey, true, "this backup was made with the passphrase that was replaced");
    const notice = B.rotationNotice(listed);
    assert.equal(notice.show, true, "the notice is shown");
    assert.match(String(notice.message), /passphrase/i, String(notice.message));
    assert.match(String(notice.message), /delete/i, String(notice.message));
    const named = [String(notice.message), ...(Array.isArray(notice.names) ? notice.names : [])].join("\n");
    assert.ok(named.includes(listed[0].name), `the notice names the backup: ${named}`);

    // A backup with no record of its own cannot be said to be old or new.
    const orphanName = `${basename(run.backupPath).replace(/\.bak$/, "")}-2.bak`;
    writeFileSync(join(backupDir, orphanName), "synthetic backup bytes");
    listed = await B.listBackups(db, keyringB, { backupDir });
    const orphan = listed.find((entry) => entry.name === orphanName);
    assert.ok(orphan, `the file with no record is listed too: ${JSON.stringify(listed)}`);
    assert.equal(orphan.madeWithOldKey, null, "a backup with no record is neither old nor new");
    assert.equal(B.rotationNotice([orphan]).show, false, "a backup with no record raises no notice");
  });

  it("test_backup_key_id_is_not_a_passphrase_derivative", async () => {
    const { db } = await scratchDb("backup-key-id");
    const keyring = await getKeyring(db, { key: KEY });
    const B = await import("../server/backups.js");

    await seedReturn(db, { id: "tr-key-id", data: mk({ wages: 32000 }) });
    const backupDir = join(ROOT, "backup-key-id-backups");
    const run = await migrateLedger(db, keyring, {
      log: () => {},
      now: new Date(2026, 10, 19, 9, 0, 0),
      backupDir,
    });
    assert.ok(run.backupPath, "the migration wrote its safety backup");

    // The two salts an identifier could have been derived from: this install's own, and the
    // fixed label.
    const saltRows = (await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = 'kdf_salt'", args: [] })).rows;
    const installSalt = String(saltRows[0]?.value ?? "");
    assert.match(installSalt, /^[0-9a-f]{32}$/, `the install salt is there to check against: ${installSalt}`);
    const derivatives = [
      scryptSync(KEY, Buffer.from(installSalt, "hex"), 16, { N: 16384 }).toString("hex"),
      scryptSync(KEY, "crow-tax-backup-key-id", 16, { N: 16384 }).toString("hex"),
    ];

    // Nothing the database keeps may hold the passphrase or anything worked out from it in
    // the clear: such a value would let anyone holding the file test passphrases offline.
    const meta = (await db.execute({ sql: "SELECT key, value FROM tax_meta", args: [] })).rows;
    assert.ok(meta.length > 0, "the database keeps its own bookkeeping");
    for (const row of meta) {
      const value = String(row.value ?? "");
      assert.equal(value.includes(KEY), false, `${row.key} holds the passphrase itself`);
      for (const derivative of derivatives) {
        assert.equal(value.includes(derivative), false, `${row.key} holds a scrypt derivative of the passphrase`);
      }
    }

    // The backup's own record names the keyring's key id, which is what says which key made
    // the file.
    const backupName = basename(run.backupPath);
    const recordRow = meta.find((row) => String(row.key) === `backup:${backupName}`);
    assert.ok(recordRow, "the migration recorded the backup it made");
    const record = JSON.parse(String(recordRow.value));
    assert.match(String(record.keyId), /^[0-9a-f]{16}$/, `the recorded key id is 16 hex characters: ${record.keyId}`);
    assert.equal(record.keyId, keyring.keyIdHex, "the recorded key id is the keyring's own");

    // A record left by an earlier release names an identifier of the old shape. Nothing can
    // say which key that is, so the listing says nothing about it either way.
    const staleId = "a".repeat(32);
    await db.execute({
      sql: "UPDATE tax_meta SET value = ? WHERE key = ?",
      args: [JSON.stringify({ ...record, keyId: staleId }), `backup:${backupName}`],
    });
    const listed = await B.listBackups(db, keyring, { backupDir });
    const entry = listed.find((item) => item.name === backupName);
    assert.ok(entry, `the backup is listed: ${JSON.stringify(listed)}`);
    assert.equal(entry.madeWithOldKey, null, "an identifier of the old shape is no answer at all");
  });

  it("test_rotation_detection_with_key_id", async () => {
    const { db } = await scratchDb("rotation-key-id");
    const B = await import("../server/backups.js");

    await seedReturn(db, { id: "tr-rotation-key", data: mk({ wages: 28000 }) });
    const backupDir = join(ROOT, "rotation-key-id-backups");
    const keyringA = await getKeyring(db, { key: KEY });
    const run = await migrateLedger(db, keyringA, {
      log: () => {},
      now: new Date(2026, 10, 19, 10, 0, 0),
      backupDir,
    });
    assert.ok(run.backupPath, "the migration wrote its safety backup");

    // Read with the keyring that made it: the key in use is the one on the record.
    let listed = await B.listBackups(db, keyringA, { backupDir });
    assert.equal(listed.length, 1, `one backup: ${JSON.stringify(listed)}`);
    assert.equal(listed[0].madeWithOldKey, false, "this backup was made with the key in use");

    // After a passphrase change the same file is read with a keyring that knows both keys.
    const keyringB = await getKeyring(db, { key: "test-key-cccccccccccccccc", previous: KEY });
    assert.notEqual(keyringB.keyIdHex, keyringA.keyIdHex, "another passphrase is another key id");
    listed = await B.listBackups(db, keyringB, { backupDir });
    assert.equal(listed[0].madeWithOldKey, true, "the key that made it has been replaced");
  });

  it("test_rotation_warning_on_change", async () => {
    const { db } = await scratchDb("rotation-warning");

    await seedReturn(db, { id: "tr-rotation-warn", data: mk({ wages: 26000 }) });
    // The backup lands next to the database file, which is where the change looks for it.
    const run = await migrateLedger(db, await getKeyring(db, { key: KEY }), {
      log: () => {},
      now: new Date(2026, 10, 19, 11, 0, 0),
    });
    assert.ok(run.backupPath, "the migration wrote its safety backup");

    // The change itself says which backups the replaced passphrase sealed.
    const warned = [];
    const moved = await reencryptToCurrentKey(db, "test-key-dddddddddddddddd", KEY, {
      warn: (message) => warned.push(String(message)),
    });
    assert.equal(typeof moved, "number", "the change reports how many records it moved");
    assert.equal(warned.length, 1, `one warning, once: ${JSON.stringify(warned)}`);
    assert.ok(
      warned[0].includes(basename(run.backupPath)),
      `the warning names the backup: ${warned[0]}`,
    );

    // A database with no backups has nothing to say.
    const { db: quiet } = await scratchDb("rotation-warning-quiet");
    const quietWarned = [];
    await reencryptToCurrentKey(quiet, "test-key-eeeeeeeeeeeeeeee", KEY, {
      warn: (message) => quietWarned.push(String(message)),
    });
    assert.deepEqual(quietWarned, [], "no backups, no warning");
  });

  it("test_purge_filed_return_warns", async () => {
    const { path } = await scratchDb("purge-filed-warning");
    const server = createTaxServer(path);
    assert.equal(await server.ledgerReady, true);

    const filedId = await newReturn(server, { tax_year: 2025 });
    await addW2(server, filedId, 55000.25);
    const calculated = await callTool(server, "crow_tax_calculate", { return_id: filedId });
    assert.ok(!calculated.isError, calculated.content[0].text);
    const marked = await callTool(server, "crow_tax_mark_filed", { return_id: filedId });
    assert.ok(!marked.isError, marked.content[0].text);

    // A filed return: the person is told what it is and how long the records are worth
    // keeping, then the same confirm instruction.
    const askedFiled = await textOf(callTool(server, "crow_tax_purge_return", { return_id: filedId, confirm: false }));
    assert.match(askedFiled, /filed/i, `the answer says the return is filed: ${askedFiled}`);
    assert.match(askedFiled, /3 years/, `the answer says the records are kept 3 years: ${askedFiled}`);
    assert.match(askedFiled, /confirm: true/i, `the answer asks for the confirm: ${askedFiled}`);

    // A return that is not filed yet says none of that.
    const draftId = await newReturn(server, { tax_year: 2024 });
    await addW2(server, draftId, 31000.5);
    const askedDraft = await textOf(callTool(server, "crow_tax_purge_return", { return_id: draftId, confirm: false }));
    assert.doesNotMatch(askedDraft, /filed/i, `a return that is not filed says nothing about filing: ${askedDraft}`);
    assert.doesNotMatch(askedDraft, /3 years/, `a return that is not filed says nothing about keeping records: ${askedDraft}`);
    assert.match(askedDraft, /confirm: true/i, `the answer still asks for the confirm: ${askedDraft}`);
  });

  it("test_panel_routes", async () => {
    // The panel router, mounted the way the gateway mounts it: express, a pass-through
    // auth middleware and redirectAfterPost, over a scratch instance of its own.
    const panelDir = join(ROOT, "panel");
    const panelHome = join(panelDir, "home");
    const panelData = join(panelDir, "data");
    const backupDir = join(panelDir, "backups");
    for (const dir of [panelHome, panelData, backupDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });

    const saved = {
      CROW_HOME: process.env.CROW_HOME,
      CROW_DATA_DIR: process.env.CROW_DATA_DIR,
      CROW_DB_PATH: process.env.CROW_DB_PATH,
      CROW_TAX_LEDGER_BACKUP_DIR: process.env.CROW_TAX_LEDGER_BACKUP_DIR,
    };
    const crowDbPath = join(panelData, "crow.db");
    process.env.CROW_HOME = panelHome;
    process.env.CROW_DATA_DIR = panelData;
    process.env.CROW_DB_PATH = crowDbPath;
    process.env.CROW_TAX_LEDGER_BACKUP_DIR = backupDir;
    writeFileSync(
      join(panelHome, "mcp-addons.json"),
      JSON.stringify({ tax: { env: { CROW_TAX_ENCRYPTION_KEY: KEY } } }),
      { mode: 0o600 },
    );

    const db = createDbClient(crowDbPath);
    opened.push(db);
    await initTaxTables(db);
    await seedReturn(db, { id: "tr-panel-1", data: mk({ year: 2026, wages: 40000 }) });

    let appServer = null;
    try {
      const express = (await import("express")).default;
      const { default: taxRouter } = await import("../panel/routes.js");
      assert.equal(typeof taxRouter, "function", "the panel exports a router factory");

      const app = express();
      app.use(express.json());
      app.use(express.urlencoded({ extended: true }));
      app.use((req, res, next) => { res.redirectAfterPost = (url) => res.redirect(303, url); next(); });
      app.use(taxRouter((req, res, next) => next()));
      appServer = await new Promise((ready) => {
        const listening = app.listen(0, "127.0.0.1", () => ready(listening));
      });
      const base = `http://127.0.0.1:${appServer.address().port}`;
      const headers = { accept: "application/json", "content-type": "application/json" };
      const stored = async () => returnRow(db, "tr-panel-1");

      const bodyOf = async (res) => {
        try { return await res.text(); } catch { return ""; }
      };
      const jsonOf = (text) => {
        try { return JSON.parse(text); } catch { return null; }
      };
      const assertRefused = (res, text, label) => {
        const parsed = jsonOf(text);
        const succeeded = res.status >= 200 && res.status < 300 && parsed?.ok !== false;
        assert.equal(succeeded, false, `${label}: ${res.status} ${text}`);
        assert.match(text, /confirm/i, `${label}: ${text}`);
      };

      // The router's start-up pass takes its own safety backup of this database before the
      // ledger migration: the Backups section lists it.
      let entries = [];
      let last = { status: 0, text: "" };
      for (let attempt = 0; attempt < 200 && entries.length === 0; attempt++) {
        const res = await fetch(`${base}/api/tax/backups`, { headers: { accept: "application/json" } });
        last = { status: res.status, text: await bodyOf(res) };
        if (res.ok) {
          const body = jsonOf(last.text);
          entries = Array.isArray(body) ? body : (body?.backups ?? body?.entries ?? []);
        }
        if (entries.length === 0) await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(last.status, 200, `GET /api/tax/backups: ${last.status} ${last.text}`);
      assert.ok(entries.length > 0, `the panel lists the backup its start-up made: ${last.text}`);
      const backupName = String(entries[0].name);

      // Mark filed, through the panel's own route.
      const marked = await fetch(`${base}/api/tax/returns/tr-panel-1/mark-filed`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      const markedText = await bodyOf(marked);
      assert.equal(marked.status, 200, markedText);
      assert.equal((await stored()).status, "filed", "the route marked the return filed");
      assert.ok((await stored()).filed_at, "the route recorded the moment");

      // Undo without the confirm is refused, and nothing moves.
      const noConfirm = await fetch(`${base}/api/tax/returns/tr-panel-1/undo-filed`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: false }),
      });
      const noConfirmText = await bodyOf(noConfirm);
      assertRefused(noConfirm, noConfirmText, "undo without confirm");
      assert.equal((await stored()).status, "filed", "the return is still filed");

      // With it, the return is open again.
      const confirmed = await fetch(`${base}/api/tax/returns/tr-panel-1/undo-filed`, {
        method: "POST",
        headers,
        body: JSON.stringify({ confirm: true }),
      });
      const confirmedText = await bodyOf(confirmed);
      assert.equal(confirmed.status, 200, confirmedText);
      const reopened = await stored();
      assert.equal(["calculated", "draft"].includes(String(reopened.status)), true, `reopened as ${reopened.status}`);
      assert.equal(reopened.filed_at ?? null, null, "the filed moment is cleared");

      // Deleting a backup without the confirm is refused, and the file stays.
      const noDelete = await fetch(`${base}/api/tax/backups/delete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: backupName, confirm: false }),
      });
      const noDeleteText = await bodyOf(noDelete);
      assertRefused(noDelete, noDeleteText, "delete a backup without confirm");
      assert.ok(existsSync(join(backupDir, backupName)), "the backup file is still there");
    } finally {
      if (appServer) await new Promise((done) => appServer.close(done));
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});