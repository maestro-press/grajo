/**
 * Crow Tax — plain ledger records for the lot-matching tests.
 *
 * The lot-matching engine reads only plain objects, so the tests build them by hand
 * instead of going through the database. Each builder fills in the fields a stored
 * record always carries and lets the test override or add anything else through
 * `extra`. Ids are given by the caller, so a test can name the lot it expects a row
 * to come out of.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/lots-match.test.js
 */

/** One account, as the ledger stores it. */
export function acct(id, accountType, owner, extra = {}) {
  return {
    id,
    name: `Acct ${id}`,
    accountType,
    owner,
    closed: false,
    ...extra,
  };
}

/** One lot: units of an asset acquired on a date for a cost. */
export function lot(id, accountId, asset, units, acquiredAt, cost, extra = {}) {
  return {
    id,
    accountId,
    asset,
    assetClass: "stock",
    units,
    acquiredAt,
    cost,
    fees: 0,
    acquisitionType: "buy",
    covered: false,
    ...extra,
  };
}

/** One disposition: units of an asset disposed of on a date for proceeds. */
export function sale(id, accountId, asset, units, disposedAt, proceeds, extra = {}) {
  return {
    id,
    accountId,
    asset,
    units,
    disposedAt,
    proceeds,
    box: "unknown",
    reportedForm: "none",
    ...extra,
  };
}

/** A self-transfer of units between two of the household's own accounts. */
export function xfer(id, fromAccountId, toAccountId, asset, units, transferredAt, extra = {}) {
  return {
    id,
    fromAccountId,
    toAccountId,
    asset,
    units,
    transferredAt,
    ...extra,
  };
}

/** A whole ledger with every list present, so a test only fills in what it needs. */
export function ledger(parts = {}) {
  return {
    accounts: [],
    lots: [],
    dispositions: [],
    transfers: [],
    washLinks: [],
    incomeItems: [],
    carryovers: [],
    ...parts,
  };
}