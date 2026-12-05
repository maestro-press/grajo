#!/usr/bin/env node

/**
 * Crow Tax — the household ledger's storage: sealed records, idempotent upserts,
 * the account types, multi-year queries, carryovers, the digest and validation.
 *
 * The ledger lives in its own `tax_`-prefixed tables of the tax database, one set
 * of rows per household. Every sensitive field sits in a sealed `payload` bound to
 * its own row, the lookup key is an HMAC index (never the plain source row id),
 * and a value moved to another row is reported as damage rather than read.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/ledger.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { V2_PREFIX, createKeyring } from "../server/crypto.js";
import { getKeyring } from "../server/at-rest.js";
import {
  ACCOUNT_TYPES,
  DEFAULT_HOUSEHOLD,
  DISPOSITION_BOXES,
  LEDGER_KINDS,
  OWNERS,
  REV_PROC_2024_28_METHODS,
  TABLE_OF,
  LedgerValidationError,
  taxYearOf,
  validateRecord,
} from "../engine/ledger-schema.js";
import {
  EMPTY_LEDGER_DIGEST,
  carryoverFor,
  ensureLedgerSchema,
  getRecord,
  ledgerDigest,
  listLedgerYears,
  listRecords,
  recalculateNeeded,
  setCarryover,
  upsertRecord,
} from "../server/ledger-db.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";
const WRONG = "test-key-wrong-cccccccccc";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-ledger-"));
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

/** One scratch database file with the return tables and the ledger's seven tables. */
async function freshDb(name) {
  const db = createDbClient(join(ROOT, `${name}-${++counted}.db`));
  opened.push(db);
  await initTaxTables(db);
  await ensureLedgerSchema(db);
  return db;
}

async function saltOf(db) {
  const row = await db.execute({ sql: "SELECT value FROM tax_meta WHERE key = 'kdf_salt'", args: [] });
  assert.equal(row.rows.length, 1, "tax_meta holds exactly one kdf_salt");
  return Buffer.from(row.rows[0].value, "hex");
}

/** A keyring over this database's salt with a passphrase that is not in use: the
 * same shape a lost or changed key has, without going through getKeyring (which
 * would refuse to open this database's own index key). */
async function wrongKeyring(db) {
  return createKeyring({ salt: await saltOf(db), key: WRONG });
}

/** A plain-language message: nothing a non-technical person cannot read, and no
 * schema wording. */
function isPlainMessage(message) {
  return typeof message === "string"
    && message.length > 0
    && !/zod|invalid_enum|expected one of|[{}]/i.test(message);
}

/** Every field of a record as it was written back. A boolean column (closed) is
 * compared by truth, the rest by value. */
function assertFields(record, fields, label) {
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "boolean") {
      assert.equal(Boolean(record[key]), value, `${label}.${key}`);
    } else {
      assert.deepEqual(record[key], value, `${label}.${key}`);
    }
  }
}

// One synthetic record per kind, with distinctive words and amounts a test can
// look for in the stored text. Amounts carry a decimal point, which base64 never
// contains, so a hit is a leak and not a coincidence.
const SAMPLES = {
  accounts: {
    fields: {
      name: "Harbor Sample Brokerage",
      accountType: "taxable",
      owner: "joint",
      custodian: "Harbor Samples Trust",
      closed: false,
      revProc202428Method: "global_allocation",
    },
    source: "manual-entry",
    sourceRowId: "acct-sample-1",
    distinctive: ["Harbor Sample Brokerage", "Harbor Samples Trust"],
  },
  lots: {
    fields: {
      accountId: "acct-sample-1",
      asset: "SMPLQ",
      assetClass: "stock",
      units: 12.5,
      acquiredAt: "2024-03-04",
      cost: 3210.5,
      fees: 1.25,
      acquisitionType: "buy",
      covered: false,
    },
    source: "csv-import",
    sourceRowId: "lot-sample-1",
    distinctive: ["SMPLQ", "3210.5", "12.5"],
  },
  dispositions: {
    fields: {
      disposedAt: "2025-06-10",
      proceeds: 4321.75,
      box: "unknown",
      accountId: "acct-sample-1",
      asset: "SMPLQ",
      units: 5.5,
      costBasis: 1500.25,
      description: "Sample lot sale",
      isLongTerm: true,
    },
    source: "csv-import",
    sourceRowId: "disp-sample-1",
    distinctive: ["SMPLQ", "4321.75", "1500.25"],
  },
  transfers: {
    fields: {
      fromAccountId: "acct-sample-1",
      toAccountId: "acct-sample-2",
      asset: "SMPLQ",
      units: 2.5,
      transferredAt: "2025-02-02",
    },
    source: "csv-import",
    sourceRowId: "transfer-sample-1",
    distinctive: ["SMPLQ", "2.5"],
  },
  wash_links: {
    fields: {
      lossDispositionId: "disp-sample-2",
      replacementLotId: "lot-sample-2",
      disallowedAmount: 123.45,
      basisAdjustment: 123.45,
      taxYear: 2025,
    },
    source: "csv-import",
    sourceRowId: "wash-sample-1",
    distinctive: ["123.45"],
  },
  income_items: {
    fields: {
      kind: "staking_reward",
      receivedAt: "2025-04-05",
      amount: 88.5,
      accountId: "acct-sample-1",
      asset: "SMPLQ",
    },
    source: "csv-import",
    sourceRowId: "income-sample-1",
    distinctive: ["88.5", "SMPLQ"],
  },
  carryovers: {
    fields: {
      shortTerm: 1200.5,
      longTerm: 800.25,
      filingStatusAtOrigin: "single",
      carrySource: "prior_return",
      taxYear: 2025,
    },
    source: "carryover",
    sourceRowId: "carry-2025",
    distinctive: ["1200.5", "800.25"],
  },
};

describe("Crow Tax — the ledger's records are sealed and idempotent", () => {
  it("test_ledger_roundtrip_encrypted", async () => {
    // The API names are the spec's: seven kinds, each with its own tax_ table.
    assert.deepEqual(LEDGER_KINDS, [
      "accounts", "lots", "dispositions", "transfers", "wash_links", "income_items", "carryovers",
    ]);
    for (const kind of LEDGER_KINDS) assert.equal(TABLE_OF[kind], `tax_${kind}`, kind);
    assert.equal(DEFAULT_HOUSEHOLD, "default");
    assert.deepEqual(ACCOUNT_TYPES, ["taxable", "ira", "roth_ira", "employer_plan"]);
    assert.deepEqual(OWNERS, ["taxpayer", "spouse", "joint"]);
    assert.deepEqual(DISPOSITION_BOXES, [
      "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "unknown",
    ]);
    assert.deepEqual(REV_PROC_2024_28_METHODS, ["unspecified", "specific_unit", "global_allocation"]);

    const db = await freshDb("roundtrip");
    const keyring = await getKeyring(db, { key: KEY });

    for (const kind of LEDGER_KINDS) {
      const sample = SAMPLES[kind];
      const taxYear = taxYearOf(kind, sample.fields);

      const written = await upsertRecord(db, keyring, kind, {
        householdId: DEFAULT_HOUSEHOLD,
        source: sample.source,
        sourceRowId: sample.sourceRowId,
        taxYear,
        ...sample.fields,
      });
      assert.equal(written.created, true, `${kind} is a new record`);
      assert.match(String(written.id), /^[0-9a-f-]{36}$/i, `${kind} gets a uuid`);

      const one = await getRecord(db, keyring, kind, written.id);
      assert.ok(one, `${kind} reads back by id`);
      assert.equal(one.id, written.id);
      assert.equal(one.householdId, DEFAULT_HOUSEHOLD);
      assert.equal(one.source, sample.source);
      assert.equal(String(one.sourceRowId), String(sample.sourceRowId), `${kind} source row id`);
      assert.equal(one.taxYear ?? null, taxYear ?? null, `${kind} tax year`);
      assertFields(one, sample.fields, kind);

      const raw = (await db.execute({
        sql: `SELECT payload, row_key FROM ${TABLE_OF[kind]} WHERE id = ?`,
        args: [written.id],
      })).rows[0];
      assert.ok(String(raw.payload).startsWith(V2_PREFIX), `${kind} payload is sealed`);
      for (const needle of sample.distinctive) {
        assert.equal(
          String(raw.payload).includes(String(needle)),
          false,
          `${kind} payload carries no plain ${JSON.stringify(needle)}`,
        );
      }
      // The lookup key is an index value, never the source row id itself.
      assert.notEqual(String(raw.row_key), String(sample.sourceRowId), `${kind} row_key is not the source row id`);
      assert.match(String(raw.row_key), /^[0-9a-f]{64}$/, `${kind} row_key is an HMAC index value`);

      const listed = await listRecords(db, keyring, kind, { householdId: DEFAULT_HOUSEHOLD });
      const found = listed.find((row) => row.id === written.id);
      assert.ok(found, `${kind} is listed`);
      assert.equal(found.householdId, DEFAULT_HOUSEHOLD);
      assertFields(found, sample.fields, `${kind} (listed)`);
    }

    // One row's payload moved into another row: the label no longer matches, so
    // the list reports damage instead of handing back the wrong record.
    const first = await upsertRecord(db, keyring, "dispositions", {
      householdId: "aad-household",
      source: "manual-entry",
      sourceRowId: "aad-1",
      taxYear: 2025,
      disposedAt: "2025-01-02",
      proceeds: 10.5,
      box: "A",
    });
    const second = await upsertRecord(db, keyring, "dispositions", {
      householdId: "aad-household",
      source: "manual-entry",
      sourceRowId: "aad-2",
      taxYear: 2025,
      disposedAt: "2025-01-03",
      proceeds: 20.5,
      box: "A",
    });
    const payloadFirst = (await db.execute({
      sql: `SELECT payload FROM ${TABLE_OF.dispositions} WHERE id = ?`,
      args: [first.id],
    })).rows[0].payload;
    await db.execute({
      sql: `UPDATE ${TABLE_OF.dispositions} SET payload = ? WHERE id = ?`,
      args: [payloadFirst, second.id],
    });
    await assert.rejects(
      async () => listRecords(db, keyring, "dispositions", { householdId: "aad-household" }),
      /damaged/i,
      "a record moved to another row is damage, never a figure",
    );

    // A passphrase that did not seal these records cannot read them.
    const wrong = await wrongKeyring(db);
    await assert.rejects(
      async () => listRecords(db, wrong, "accounts", { householdId: DEFAULT_HOUSEHOLD }),
      /different encryption key/,
    );
  });

  it("test_idempotent_upsert", async () => {
    const db = await freshDb("idempotent");
    const keyring = await getKeyring(db, { key: KEY });

    const first = await upsertRecord(db, keyring, "dispositions", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "csv-import",
      sourceRowId: "row-7",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 111.25,
      costBasis: 100.5,
      box: "B",
    });
    assert.equal(first.created, true);

    // The same (household, source, source row id) is the same record: no second
    // row, the same id, and the field that changed is updated.
    const again = await upsertRecord(db, keyring, "dispositions", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "csv-import",
      sourceRowId: "row-7",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 222.5,
      costBasis: 100.5,
      box: "B",
    });
    assert.equal(again.created, false, "the second write is an update");
    assert.equal(again.id, first.id, "the same row keeps its id");
    const reread = await getRecord(db, keyring, "dispositions", first.id);
    assert.equal(reread.proceeds, 222.5, "the changed field is the stored one");
    assert.equal(reread.costBasis, 100.5);

    // Another source, or another household, with the same source row id is a
    // separate record.
    const otherSource = await upsertRecord(db, keyring, "dispositions", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "other-import",
      sourceRowId: "row-7",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 333.5,
      box: "B",
    });
    assert.equal(otherSource.created, true);
    assert.notEqual(otherSource.id, first.id);

    const otherHousehold = await upsertRecord(db, keyring, "dispositions", {
      householdId: "second-household",
      source: "csv-import",
      sourceRowId: "row-7",
      taxYear: 2025,
      disposedAt: "2025-03-04",
      proceeds: 444.5,
      box: "B",
    });
    assert.equal(otherHousehold.created, true);
    assert.notEqual(otherHousehold.id, first.id);

    const total = Number((await db.execute({
      sql: `SELECT COUNT(*) AS n FROM ${TABLE_OF.dispositions}`,
      args: [],
    })).rows[0].n);
    assert.equal(total, 3, "one row per (household, source, source row id)");
    const mine = Number((await db.execute({
      sql: `SELECT COUNT(*) AS n FROM ${TABLE_OF.dispositions} WHERE household_id = ?`,
      args: [DEFAULT_HOUSEHOLD],
    })).rows[0].n);
    assert.equal(mine, 2);

    // The uniqueness is the database's own rule, not only the function's: a raw
    // insert of the same (household_id, source, row_key) trips the index.
    const row = (await db.execute({
      sql: `SELECT household_id, tax_year, source, row_key FROM ${TABLE_OF.dispositions} WHERE id = ?`,
      args: [first.id],
    })).rows[0];
    await assert.rejects(
      async () => db.execute({
        sql: `INSERT INTO ${TABLE_OF.dispositions} (id, household_id, tax_year, source, row_key, payload)
              VALUES ('duplicate-row', ?, ?, ?, ?, ?)`,
        args: [row.household_id, row.tax_year, row.source, row.row_key, `${V2_PREFIX}AAAA`],
      }),
      /unique|constraint/i,
    );
  });

  it("test_account_types", async () => {
    const db = await freshDb("accounts");
    const keyring = await getKeyring(db, { key: KEY });

    // Every account type with every owner, the shared `joint` one included.
    let made = 0;
    for (const accountType of ACCOUNT_TYPES) {
      for (const owner of OWNERS) {
        const written = await upsertRecord(db, keyring, "accounts", {
          householdId: DEFAULT_HOUSEHOLD,
          source: "manual-entry",
          sourceRowId: `acct-${accountType}-${owner}`,
          taxYear: null,
          name: `Sample ${accountType} account`,
          accountType,
          owner,
          custodian: "Sample Custodian",
        });
        assert.equal(written.created, true, `${accountType}/${owner} is accepted`);
        const record = await getRecord(db, keyring, "accounts", written.id);
        assert.equal(record.accountType, accountType, `${accountType}/${owner} type`);
        assert.equal(record.owner, owner, `${accountType}/${owner} owner`);
        made++;
      }
    }
    assert.equal(made, ACCOUNT_TYPES.length * OWNERS.length);

    // A closed account (an exchange an earlier year held) keeps its flag, and the
    // plain columns stay plain while the name and custodian are sealed.
    const closed = await upsertRecord(db, keyring, "accounts", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "manual-entry",
      sourceRowId: "acct-closed-exchange",
      taxYear: null,
      name: "Closed Sample Exchange",
      accountType: "taxable",
      owner: "taxpayer",
      custodian: "Sample Exchange Holdings",
      closed: true,
    });
    const closedRecord = await getRecord(db, keyring, "accounts", closed.id);
    assert.equal(Boolean(closedRecord.closed), true, "a closed account keeps the flag");
    assert.equal(closedRecord.name, "Closed Sample Exchange");

    const raw = (await db.execute({
      sql: `SELECT account_type, owner, closed, payload FROM ${TABLE_OF.accounts} WHERE id = ?`,
      args: [closed.id],
    })).rows[0];
    assert.equal(raw.account_type, "taxable", "account type is a plain column");
    assert.equal(raw.owner, "taxpayer", "owner is a plain column");
    assert.ok(Number(raw.closed) === 1, `closed is a plain column: ${raw.closed}`);
    assert.ok(String(raw.payload).startsWith(V2_PREFIX), "the rest is sealed");
    assert.equal(String(raw.payload).includes("Closed Sample Exchange"), false, "the name is sealed");
    assert.equal(String(raw.payload).includes("Sample Exchange Holdings"), false, "the custodian is sealed");

    // A type or an owner the ledger does not know is refused in plain words.
    const badType = { name: "Sample account", accountType: "brokerage", owner: "taxpayer" };
    assert.throws(
      () => validateRecord("accounts", badType),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
      "an unknown account type is a plain validation error",
    );
    assert.throws(
      () => validateRecord("accounts", badType),
      /type/i,
      "the message says which field is wrong",
    );
    await assert.rejects(
      async () => upsertRecord(db, keyring, "accounts", {
        householdId: DEFAULT_HOUSEHOLD,
        source: "manual-entry",
        sourceRowId: "acct-bad-type",
        name: "Sample account",
        accountType: "brokerage",
        owner: "taxpayer",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
    );

    assert.throws(
      () => validateRecord("accounts", { name: "Sample account", accountType: "taxable", owner: "dependent" }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message) && /owner/i.test(err.message),
      "an unknown owner is a plain validation error naming the owner",
    );
    await assert.rejects(
      async () => upsertRecord(db, keyring, "accounts", {
        householdId: DEFAULT_HOUSEHOLD,
        source: "manual-entry",
        sourceRowId: "acct-bad-owner",
        name: "Sample account",
        accountType: "taxable",
        owner: "dependent",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
    );

    // The per-wallet method record for a digital-asset account: one default, two
    // accepted values, anything else refused.
    const defaulted = await upsertRecord(db, keyring, "accounts", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "manual-entry",
      sourceRowId: "acct-method-default",
      name: "Sample Wallet Account",
      accountType: "taxable",
      owner: "taxpayer",
    });
    assert.equal(
      (await getRecord(db, keyring, "accounts", defaulted.id)).revProc202428Method,
      "unspecified",
      "the method defaults to unspecified",
    );

    for (const method of ["specific_unit", "global_allocation"]) {
      const written = await upsertRecord(db, keyring, "accounts", {
        householdId: DEFAULT_HOUSEHOLD,
        source: "manual-entry",
        sourceRowId: `acct-method-${method}`,
        name: `Sample ${method} account`,
        accountType: "taxable",
        owner: "taxpayer",
        revProc202428Method: method,
      });
      assert.equal(
        (await getRecord(db, keyring, "accounts", written.id)).revProc202428Method,
        method,
        `${method} is accepted`,
      );
    }
    assert.throws(
      () => validateRecord("accounts", {
        name: "Sample account",
        accountType: "taxable",
        owner: "taxpayer",
        revProc202428Method: "average_cost",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
      "an unlisted method is refused",
    );
  });

  it("test_multi_year_query", async () => {
    const db = await freshDb("years");
    const keyring = await getKeyring(db, { key: KEY });

    // One household with a disposition in each of three years, a second household
    // in one of them, one income item and the carryovers.
    for (const year of [2024, 2025, 2026]) {
      await upsertRecord(db, keyring, "dispositions", {
        householdId: "household-one",
        source: "csv-import",
        sourceRowId: `disp-${year}`,
        taxYear: year,
        disposedAt: `${year}-06-01`,
        proceeds: 100.5 + (year - 2024),
        box: "A",
      });
    }
    await upsertRecord(db, keyring, "income_items", {
      householdId: "household-one",
      source: "form-1099",
      sourceRowId: "income-2025",
      taxYear: 2025,
      kind: "interest",
      receivedAt: "2025-02-02",
      amount: 12.5,
    });
    await upsertRecord(db, keyring, "dispositions", {
      householdId: "household-two",
      source: "csv-import",
      sourceRowId: "disp-household-two",
      taxYear: 2025,
      disposedAt: "2025-06-01",
      proceeds: 9.5,
      box: "A",
    });

    // By one tax year.
    const only2025 = await listRecords(db, keyring, "dispositions", {
      householdId: "household-one",
      taxYear: 2025,
    });
    assert.equal(only2025.length, 1);
    assert.equal(String(only2025[0].sourceRowId), "disp-2025");
    assert.equal(only2025[0].taxYear, 2025);

    // A range of years, both ends inclusive.
    const range = await listRecords(db, keyring, "dispositions", {
      householdId: "household-one",
      fromYear: 2025,
      toYear: 2026,
    });
    assert.deepEqual(range.map((row) => row.taxYear).sort(), [2025, 2026]);

    const upTo2025 = await listRecords(db, keyring, "dispositions", {
      householdId: "household-one",
      toYear: 2025,
    });
    assert.deepEqual(upTo2025.map((row) => row.taxYear).sort(), [2024, 2025]);

    // The years the household has entries in.
    await setCarryover(db, keyring, {
      householdId: "household-one",
      taxYear: 2026,
      shortTerm: 3000,
      longTerm: 0,
      filingStatusAtOrigin: "single",
      carrySource: "prior_return",
    });
    assert.deepEqual(
      await listLedgerYears(db, { householdId: "household-one" }),
      [2024, 2025, 2026],
    );

    // Households never see each other's records or years.
    const other = await listRecords(db, keyring, "dispositions", { householdId: "household-two" });
    assert.equal(other.length, 1);
    assert.equal(String(other[0].sourceRowId), "disp-household-two");
    assert.deepEqual(await listLedgerYears(db, { householdId: "household-two" }), [2025]);

    // One carryover source per year: a second write for the same year replaces it
    // rather than adding a row, and different years are different rows.
    const replaced = await setCarryover(db, keyring, {
      householdId: "household-one",
      taxYear: 2026,
      shortTerm: 2500,
      longTerm: 400,
      filingStatusAtOrigin: "single",
      carrySource: "guided_entry",
    });
    assert.ok(replaced);
    await setCarryover(db, keyring, {
      householdId: "household-one",
      taxYear: 2027,
      shortTerm: 1000,
      longTerm: 200,
      filingStatusAtOrigin: "single",
      carrySource: "prior_return",
    });

    const carryRows = (await db.execute({
      sql: `SELECT tax_year FROM ${TABLE_OF.carryovers} WHERE household_id = ? ORDER BY tax_year`,
      args: ["household-one"],
    })).rows;
    assert.deepEqual(carryRows.map((row) => row.tax_year), [2026, 2027], "one row per year");

    const used = await carryoverFor(db, keyring, {
      householdId: "household-one",
      taxYear: 2026,
      filingStatus: "single",
    });
    assert.equal(used.shortTerm, 2500, "the later write is the one that counts");
    assert.equal(used.longTerm, 400);
    assert.equal(used.carrySource, "guided_entry");

    assert.deepEqual(
      await listLedgerYears(db, { householdId: "household-one" }),
      [2024, 2025, 2026, 2027],
    );
  });

  it("test_needs_basis_is_never_coerced_to_zero", async () => {
    const db = await freshDb("needs-basis");
    const keyring = await getKeyring(db, { key: KEY });

    // A disposition whose basis nobody knows yet: no cost basis at all, and the
    // flag that says so. Nothing may turn that into a zero or a guess.
    const written = await upsertRecord(db, keyring, "dispositions", {
      householdId: DEFAULT_HOUSEHOLD,
      source: "csv-import",
      sourceRowId: "disp-needs-basis",
      taxYear: 2025,
      disposedAt: "2025-08-09",
      proceeds: 900.5,
      box: "unknown",
      asset: "SMPLQ",
      units: 3.5,
      needsBasis: true,
    });
    assert.equal(written.created, true);

    const record = await getRecord(db, keyring, "dispositions", written.id);
    assert.equal(record.needsBasis, true, "the flag is kept");
    assert.equal(record.costBasis ?? null, null, "no basis was invented");
    assert.notEqual(record.costBasis, 0, "a missing basis is never a zero");
    assert.equal(record.proceeds, 900.5);
  });

  it("test_validation_rejects_bad_values", async () => {
    const db = await freshDb("validation");
    const keyring = await getKeyring(db, { key: KEY });

    // A disposition whose sale date is not a form date.
    assert.throws(
      () => validateRecord("dispositions", { disposedAt: "03/04/2025", proceeds: 100.5 }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
      "a sale date that is not YYYY-MM-DD is refused",
    );
    await assert.rejects(
      async () => upsertRecord(db, keyring, "dispositions", {
        householdId: DEFAULT_HOUSEHOLD,
        source: "manual-entry",
        sourceRowId: "disp-bad-date",
        taxYear: 2025,
        disposedAt: "03/04/2025",
        proceeds: 100.5,
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
    );

    // A lot with no units is not a lot.
    assert.throws(
      () => validateRecord("lots", {
        accountId: "acct-sample-1",
        asset: "SMPLQ",
        assetClass: "stock",
        units: 0,
        acquiredAt: "2024-03-04",
        cost: 100.5,
        acquisitionType: "buy",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
      "a lot of zero units is refused",
    );
    await assert.rejects(
      async () => upsertRecord(db, keyring, "lots", {
        householdId: DEFAULT_HOUSEHOLD,
        source: "csv-import",
        sourceRowId: "lot-bad-units",
        accountId: "acct-sample-1",
        asset: "SMPLQ",
        assetClass: "stock",
        units: 0,
        acquiredAt: "2024-03-04",
        cost: 100.5,
        acquisitionType: "buy",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
    );

    // A carryover cannot be negative.
    await assert.rejects(
      async () => setCarryover(db, keyring, {
        householdId: DEFAULT_HOUSEHOLD,
        taxYear: 2025,
        shortTerm: -1,
        longTerm: 0,
        filingStatusAtOrigin: "single",
        carrySource: "prior_return",
      }),
      (err) => err instanceof LedgerValidationError && isPlainMessage(err.message),
      "a negative carryover is refused",
    );

    // None of the refused writes left a row behind.
    for (const kind of ["dispositions", "lots", "carryovers"]) {
      const counted = Number((await db.execute({
        sql: `SELECT COUNT(*) AS n FROM ${TABLE_OF[kind]} WHERE household_id = ?`,
        args: [DEFAULT_HOUSEHOLD],
      })).rows[0].n);
      assert.equal(counted, 0, `${kind} holds nothing after the refused writes`);
    }
  });

  it("test_carryover_split_needs_review", async () => {
    const db = await freshDb("carryover-split");
    const keyring = await getKeyring(db, { key: KEY });

    // No carryover for that year at all.
    assert.equal(
      await carryoverFor(db, keyring, {
        householdId: DEFAULT_HOUSEHOLD,
        taxYear: 2024,
        filingStatus: "single",
      }),
      null,
    );

    await setCarryover(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2025,
      shortTerm: 1200,
      longTerm: 800,
      filingStatusAtOrigin: "single",
      carrySource: "prior_return",
    });

    // The same status passes the two numbers through unchanged.
    const same = await carryoverFor(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2025,
      filingStatus: "single",
    });
    assert.equal(same.shortTerm, 1200);
    assert.equal(same.longTerm, 800);
    assert.equal(same.carrySource, "prior_return");
    assert.ok(!same.blocked);

    // Single to a joint return passes too.
    const toJoint = await carryoverFor(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2025,
      filingStatus: "mfj",
    });
    assert.equal(toJoint.shortTerm, 1200);
    assert.equal(toJoint.longTerm, 800);

    // A joint return's carryover asked for on a separate return: the split is not
    // decided, so the numbers are withheld and the user is asked to review.
    await setCarryover(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2026,
      shortTerm: 2000,
      longTerm: 500,
      filingStatusAtOrigin: "mfj",
      carrySource: "prior_return",
    });
    const jointToSeparate = await carryoverFor(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2026,
      filingStatus: "mfs",
    });
    assert.equal(jointToSeparate.blocked, true, "joint to separate is blocked");
    assert.equal(jointToSeparate.needsReview, "carryover split needs review");
    assert.match(jointToSeparate.message, /needs review/i);
    assert.match(jointToSeparate.message, /split/i);
    assert.equal("shortTerm" in jointToSeparate, false, "no numbers are offered");
    assert.equal("longTerm" in jointToSeparate, false, "no numbers are offered");

    // And the other direction: two separate returns' carryovers, asked for on one
    // joint return. Each spouse's own figures are known, so the two add up.
    await setCarryover(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2027,
      owner: "taxpayer",
      shortTerm: 900,
      longTerm: 100,
      filingStatusAtOrigin: "mfs",
      carrySource: "prior_return",
    });
    await setCarryover(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2027,
      owner: "spouse",
      shortTerm: 400,
      longTerm: 50,
      filingStatusAtOrigin: "mfs",
      carrySource: "prior_return",
    });
    const separateToJoint = await carryoverFor(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2027,
      filingStatus: "mfj",
    });
    assert.ok(!separateToJoint.blocked, "two separate carryovers add up on a joint return");
    assert.equal(separateToJoint.shortTerm, 1300, "the short-term losses add up");
    assert.equal(separateToJoint.longTerm, 150, "the long-term losses add up");

    // Any other change of status keeps the numbers as they are.
    await setCarryover(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2028,
      shortTerm: 700,
      longTerm: 300,
      filingStatusAtOrigin: "hoh",
      carrySource: "prior_return",
    });
    const otherChange = await carryoverFor(db, keyring, {
      householdId: DEFAULT_HOUSEHOLD,
      taxYear: 2028,
      filingStatus: "single",
    });
    assert.ok(!otherChange.blocked);
    assert.equal(otherChange.shortTerm, 700);
    assert.equal(otherChange.longTerm, 300);
  });

  it("test_ledger_digest_and_recalculate_flag", async () => {
    const db = await freshDb("digest");
    const keyring = await getKeyring(db, { key: KEY });
    const household = "digest-household";

    // Nothing recorded yet: the fixed empty digest, and the same value twice.
    const empty = await ledgerDigest(db, keyring, household, 2025);
    assert.equal(empty, EMPTY_LEDGER_DIGEST);
    assert.equal(await ledgerDigest(db, keyring, household, 2025), empty, "stable across calls");
    assert.match(String(EMPTY_LEDGER_DIGEST), /^[0-9a-f]{64}$/, "a hex sha256");

    // The recalculation flag reads the digest stored with a result.
    assert.equal(recalculateNeeded({ ledgerDigest: empty }, empty), false);
    assert.equal(recalculateNeeded({ ledgerDigest: empty }, "abc123"), true);
    // A result with no digest at all predates the ledger: nobody can say whether it is
    // out of date, so the answer is neither yes nor no.
    assert.equal(recalculateNeeded(null, EMPTY_LEDGER_DIGEST), "unknown", "no stored result: unknown");
    assert.equal(recalculateNeeded(undefined, EMPTY_LEDGER_DIGEST), "unknown");
    assert.equal(recalculateNeeded({}, "abc123"), "unknown", "a result with no digest predates the ledger");

    await upsertRecord(db, keyring, "dispositions", {
      householdId: household,
      source: "csv-import",
      sourceRowId: "disp-2024",
      taxYear: 2024,
      disposedAt: "2024-05-05",
      proceeds: 100.5,
      box: "A",
    });
    const digest2024 = await ledgerDigest(db, keyring, household, 2024);
    assert.notEqual(digest2024, empty, "a record changes the digest");

    // A record in a later year leaves the earlier year's digest as it was.
    await upsertRecord(db, keyring, "dispositions", {
      householdId: household,
      source: "csv-import",
      sourceRowId: "disp-2026",
      taxYear: 2026,
      disposedAt: "2026-05-05",
      proceeds: 300.5,
      box: "A",
    });
    assert.equal(await ledgerDigest(db, keyring, household, 2024), digest2024);
    const digest2026 = await ledgerDigest(db, keyring, household, 2026);
    assert.notEqual(digest2026, digest2024);

    // A changed record.
    await upsertRecord(db, keyring, "dispositions", {
      householdId: household,
      source: "csv-import",
      sourceRowId: "disp-2024",
      taxYear: 2024,
      disposedAt: "2024-05-05",
      proceeds: 101.5,
      box: "A",
    });
    const afterChange = await ledgerDigest(db, keyring, household, 2026);
    assert.notEqual(afterChange, digest2026, "a changed record changes the digest");
    assert.equal(
      recalculateNeeded({ ledgerDigest: digest2026 }, afterChange),
      true,
      "the stored result is stale",
    );

    // An added record.
    const added = await upsertRecord(db, keyring, "dispositions", {
      householdId: household,
      source: "csv-import",
      sourceRowId: "disp-2026-b",
      taxYear: 2026,
      disposedAt: "2026-07-07",
      proceeds: 400.5,
      box: "A",
    });
    const afterAdd = await ledgerDigest(db, keyring, household, 2026);
    assert.notEqual(afterAdd, afterChange, "an added record changes the digest");

    // A removed record, which takes the digest back to where it was.
    await db.execute({
      sql: `DELETE FROM ${TABLE_OF.dispositions} WHERE id = ?`,
      args: [added.id],
    });
    const restored = await ledgerDigest(db, keyring, household, 2026);
    assert.equal(restored, afterChange, "removing a record takes the digest back");
    assert.equal(await ledgerDigest(db, keyring, household, 2026), restored, "and the digest is stable again");
    assert.equal(
      recalculateNeeded({ ledgerDigest: restored }, restored),
      false,
      "the flag clears once the numbers match again",
    );
  });
});