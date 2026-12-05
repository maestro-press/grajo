#!/usr/bin/env node

/**
 * Crow Tax — whose loss a carryover record is (server/ledger-db.js `setCarryover`).
 *
 * A carryover is one person's: when nobody is named it belongs to the taxpayer, except
 * that a loss carried out of a joint return is the joint return's until it is attributed
 * to one of the spouses. The owner the record is stored under is the owner the row id says
 * it is stored under, so a carryover can never be written as one owner's and read back as
 * another's — and an owner the household has no record for is given nothing at all, never
 * somebody else's figures.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/lots-carryover-owner.test.js
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { getKeyring } from "../server/at-rest.js";
import { carryoverFor, ensureLedgerSchema, listRecords, setCarryover } from "../server/ledger-db.js";

// Synthetic values only.
const KEY = "test-key-aaaaaaaaaaaaaaaa";

const ROOT = mkdtempSync(join(tmpdir(), "crow-tax-carryover-owner-"));
process.env.CROW_HOME = join(ROOT, "home");
mkdirSync(process.env.CROW_HOME, { recursive: true });
// The folder the at-rest sweep looks in for forms an earlier release wrote: a scratch
// folder here, so no test ever looks inside the worktree.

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

describe("Crow Tax — whose carryover a record is", () => {
  it("test_set_carryover_stores_owner", async () => {
    const db = await freshDb("carryover-owner");
    const keyring = await getKeyring(db, { key: KEY });

    const listing = (taxYear) => listRecords(db, keyring, "carryovers", { taxYear });
    const ask = (taxYear, filingStatus, owner) => carryoverFor(db, keyring, {
      taxYear,
      filingStatus,
      ...(owner === undefined ? {} : { owner }),
    });

    // A loss carried into 2026 out of a single return, with nobody named as its owner: the
    // record is the taxpayer's, and the row id it is stored under says so too.
    await setCarryover(db, keyring, {
      taxYear: 2026,
      shortTerm: 500,
      longTerm: 0,
      filingStatusAtOrigin: "single",
      carrySource: "guided_entry",
    });
    let rows = await listing(2026);
    assert.equal(rows.length, 1, "one year, one owner, one record");
    assert.equal(rows[0].owner, "taxpayer", "an unnamed owner of a single return is the taxpayer");
    assert.equal(String(rows[0].sourceRowId), "2026:taxpayer", "the row id names the year and the owner");
    assert.equal(rows[0].shortTerm, 500, "the figure written is the figure stored");
    assert.equal(rows[0].carrySource, "guided_entry", "where the figures came from is kept");

    // The taxpayer's own return gets that record's figures back.
    const mine = await ask(2026, "single", "taxpayer");
    assert.ok(mine, "the taxpayer's own record is there to use");
    assert.equal(mine.shortTerm, 500, "the short-term loss carried in");
    assert.equal(mine.longTerm, 0, "and no long-term loss");

    // A loss carried out of a joint return, with nobody named: it is the joint return's
    // until it is attributed to a spouse, so the record is stored as the joint owner's.
    await setCarryover(db, keyring, {
      taxYear: 2027,
      shortTerm: 700,
      longTerm: 250,
      filingStatusAtOrigin: "mfj",
      carrySource: "prior_return",
    });
    rows = await listing(2027);
    assert.equal(rows.length, 1, "one record for the joint return");
    assert.equal(rows[0].owner, "joint", "an unnamed owner out of a joint return is the joint return");
    assert.equal(String(rows[0].sourceRowId), "2027:joint", "the row id says the same thing");
    // A joint return is the one return the joint record passes through on.
    const joint = await ask(2027, "mfj");
    assert.ok(joint, "the joint record is there to use");
    assert.equal(joint.shortTerm, 700, "the short-term loss carried in");
    assert.equal(joint.longTerm, 250, "and the long-term loss with it");

    // A named owner is kept as it was named, in the record and in the row id.
    await setCarryover(db, keyring, {
      taxYear: 2028,
      owner: "spouse",
      shortTerm: 300,
      longTerm: 40,
      filingStatusAtOrigin: "mfs",
      carrySource: "guided_entry",
    });
    rows = await listing(2028);
    assert.equal(rows.length, 1, "one record for the spouse's own year");
    assert.equal(rows[0].owner, "spouse", "the owner named is the owner stored");
    assert.equal(String(rows[0].sourceRowId), "2028:spouse", "the row id names the year and the spouse");

    // The spouse's own record is never handed to the taxpayer: a separate return that names
    // the taxpayer has no record of its own, so it is given nothing at all.
    assert.equal(
      await ask(2028, "mfs", "taxpayer"),
      null,
      "another owner's carryover is never passed through",
    );
    const hers = await ask(2028, "mfs", "spouse");
    assert.ok(hers, "the spouse's own record is there to use");
    assert.equal(hers.shortTerm, 300, "the spouse's own short-term loss");

    // The same owner written a second time is the same record: one row, the later figures.
    await setCarryover(db, keyring, {
      taxYear: 2028,
      owner: "spouse",
      shortTerm: 650,
      longTerm: 40,
      filingStatusAtOrigin: "mfs",
      carrySource: "guided_entry",
    });
    rows = await listing(2028);
    assert.equal(rows.length, 1, "the same owner in the same year is one record, not two");
    assert.equal(rows[0].owner, "spouse", "still the spouse's");
    assert.equal(String(rows[0].sourceRowId), "2028:spouse", "still under the same row id");
    assert.equal(rows[0].shortTerm, 650, "the later write is the one that counts");
    const replaced = await ask(2028, "mfs", "spouse");
    assert.ok(replaced, "the spouse's record is still there to use");
    assert.equal(replaced.shortTerm, 650, "and the later figure is the one handed back");
  });
});