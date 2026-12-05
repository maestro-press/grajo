/**
 * Crow Tax — Table Initialization
 *
 * Creates the tax_returns and tax_meta tables. Safe to re-run.
 *
 * `status_mac` seals each return's own status, with the household it belongs to and the version
 * of that pair (`at-rest.js`): a database made by an earlier release gets the column from
 * `ensureFilingSchema` in filing.js, which also adds `status_v`.
 */

export async function initTaxTables(db) {
  await db.executeMultiple(`
    CREATE TABLE IF NOT EXISTS tax_returns (
      id TEXT PRIMARY KEY,
      tax_year INTEGER NOT NULL,
      filing_status TEXT NOT NULL,
      data TEXT NOT NULL,
      result TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      status_mac TEXT,
      status_v INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_tax_returns_year ON tax_returns(tax_year);
    CREATE INDEX IF NOT EXISTS idx_tax_returns_status ON tax_returns(status);

    CREATE TABLE IF NOT EXISTS tax_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}