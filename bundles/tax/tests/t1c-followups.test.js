/**
 * Crow Tax — T1c re-review follow-ups: the dates of birth a new return takes,
 * the one date rule both tools answer to, and a W-2 a document row marks as
 * shared.
 *
 * Every value here is synthetic.
 *
 * Run: node --test tests/t1c-followups.test.js
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The server reads the key when it seals a return, so any value is fine here.
process.env.CROW_TAX_ENCRYPTION_KEY = process.env.CROW_TAX_ENCRYPTION_KEY || "test-t1c-followups-key";

// A scratch instance home when this run has none: nothing here may touch the real one.
import "./helpers/era-home.js";

import { createTaxServer } from "../server/server.js";
import { createDbClient } from "../server/db.js";
import { initTaxTables } from "../server/init-tables.js";
import { readStoredReturn } from "./helpers/at-rest.js";
import { aadFor, documentMac, getKeyring, sealJson } from "../server/at-rest.js";

// Each server suite gets its own scratch folder and database file.
const RETURNS_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-followups-returns-"));
const RETURNS_DB = join(RETURNS_TMP, "returns.db");
// The folder migrateAtRest sweeps for plain forms an earlier release wrote: a scratch
// folder here, so a server start never looks inside the worktree's bundles/tax/pdf/output.
const LEGACY_PDF_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-followups-legacy-pdf-"));
after(() => { try { rmSync(LEGACY_PDF_TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const DOCS_TMP = mkdtempSync(join(tmpdir(), "crow-tax-t1c-followups-docs-"));
const DOCS_DB = join(DOCS_TMP, "documents.db");

// Dates of birth a new return must not take: a month that does not exist, a day
// February never has, a two-digit year, an American-style date, something that
// is not a date at all, and an empty string. The first two are the values the
// crow_tax_set_schedule_1a date test in t1c-review-fixes.test.js uses.
const BAD_DOBS = ["1985-13-01", "1985-02-30", "85-01-01", "1985/01/01", "not a date", ""];

// Dates of birth a new return takes: a plain one, and a real leap day.
const REAL_DOBS = ["1985-12-31", "1984-02-29"];

// The American-style date is the other value the crow_tax_set_schedule_1a test
// in t1c-review-fixes.test.js uses.
const SCHEDULE_1A_BAD_DOB = "12/31/1985";

// Eight candidates both tools have to answer the same way: the two the return
// stores as they stand, and six that are not a date a form can carry.
const AGREEMENT_DOBS = [
  "1985-12-31",
  "1984-02-29",
  "1985-13-01",
  "1985-02-30",
  "85-01-01",
  "1985/01/01",
  SCHEDULE_1A_BAD_DOB,
  "not a date",
];

function textOf(result) {
  return result?.content?.[0]?.text ?? "";
}

// --- A new return answers for its own dates of birth ------------------------

describe("T1c follow-ups — a new return answers for its dates of birth", () => {
  let server;
  let db;

  async function callTool(toolName, params) {
    const tool = server._registeredTools[toolName];
    if (!tool) {
      throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
    }
    return tool.handler(params, {});
  }

  async function countReturns() {
    const counted = await db.execute({ sql: "SELECT COUNT(*) AS n FROM tax_returns", args: [] });
    return Number(counted.rows[0].n);
  }

  // A single filing with nothing but the taxpayer on it.
  function singleReturn(overrides = {}) {
    return {
      tax_year: 2025,
      filing_status: "single",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      ...overrides,
    };
  }

  // A joint filing with a spouse, so a spouse date of birth has a person to
  // belong to.
  function jointReturn(overrides = {}) {
    return {
      tax_year: 2025,
      filing_status: "mfj",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      spouse_name: "B Sample",
      spouse_ssn: "000000001",
      ...overrides,
    };
  }

  function idOf(result) {
    const match = textOf(result).match(/ID: (tr-\S+)/);
    assert.ok(match, textOf(result));
    return match[1];
  }

  before(async () => {
    db = createDbClient(RETURNS_DB);
    await initTaxTables(db);
    server = createTaxServer(RETURNS_DB);
  });

  after(() => {
    try { rmSync(RETURNS_TMP, { recursive: true, force: true }); } catch {}
  });

  it("test_new_return_rejects_bad_dob", async () => {
    // A taxpayer date of birth that is not a real ISO date: refused, with the
    // field named first so the answer says which one to fix.
    for (const bad of BAD_DOBS) {
      const before = await countReturns();
      const rejected = await callTool("crow_tax_new_return", singleReturn({ taxpayer_dob: bad }));

      assert.equal(rejected.isError, true, `taxpayer_dob ${JSON.stringify(bad)} should be refused`);
      const text = textOf(rejected);
      assert.ok(text.startsWith("taxpayer_dob:"), `message for ${JSON.stringify(bad)}: ${text}`);
      assert.equal(await countReturns(), before, `a refused call for ${JSON.stringify(bad)} saved nothing`);
    }

    // The same dates on the spouse, with a spouse on the return.
    for (const bad of BAD_DOBS) {
      const before = await countReturns();
      const rejected = await callTool("crow_tax_new_return", jointReturn({ spouse_dob: bad }));

      assert.equal(rejected.isError, true, `spouse_dob ${JSON.stringify(bad)} should be refused`);
      const text = textOf(rejected);
      assert.ok(text.startsWith("spouse_dob:"), `message for ${JSON.stringify(bad)}: ${text}`);
      assert.equal(await countReturns(), before, `a refused call for ${JSON.stringify(bad)} saved nothing`);
    }

    // The set the Schedule 1-A date test uses is refused here as well.
    const beforeSlash = await countReturns();
    const slash = await callTool("crow_tax_new_return", singleReturn({ taxpayer_dob: SCHEDULE_1A_BAD_DOB }));
    assert.equal(slash.isError, true, textOf(slash));
    assert.ok(textOf(slash).startsWith("taxpayer_dob:"), textOf(slash));
    assert.equal(await countReturns(), beforeSlash);

    // A real date is taken and lands on the stored return as it was written.
    for (const good of REAL_DOBS) {
      const created = await callTool("crow_tax_new_return", singleReturn({ taxpayer_dob: good }));
      assert.ok(!created.isError, textOf(created));

      const stored = await readStoredReturn(db, idOf(created));
      assert.equal(stored.taxpayer.dateOfBirth, good);
    }

    // A real date of birth for the spouse is stored on the spouse.
    const joint = await callTool("crow_tax_new_return", jointReturn({ spouse_dob: "1984-02-29" }));
    assert.ok(!joint.isError, textOf(joint));
    const jointStored = await readStoredReturn(db, idOf(joint));
    assert.equal(jointStored.spouse.dateOfBirth, "1984-02-29");

    // A return with no date of birth at all is still a return.
    const beforeNone = await countReturns();
    const none = await callTool("crow_tax_new_return", singleReturn());
    assert.ok(!none.isError, textOf(none));
    assert.equal(await countReturns(), beforeNone + 1);
    const noneStored = await readStoredReturn(db, idOf(none));
    assert.ok(!noneStored.taxpayer.dateOfBirth, JSON.stringify(noneStored.taxpayer));
  });

  it("test_new_return_same_date_rule_as_schedule_1a", async () => {
    // A return for crow_tax_set_schedule_1a to write a date of birth onto.
    const holder = await callTool("crow_tax_new_return", singleReturn());
    assert.ok(!holder.isError, textOf(holder));
    const holderId = idOf(holder);

    for (const candidate of AGREEMENT_DOBS) {
      const viaNewReturn = await callTool("crow_tax_new_return", singleReturn({ taxpayer_dob: candidate }));
      const viaSchedule1A = await callTool("crow_tax_set_schedule_1a", {
        return_id: holderId,
        taxpayer_date_of_birth: candidate,
      });

      const newReturnRefused = viaNewReturn.isError === true;
      const schedule1ARefused = viaSchedule1A.isError === true;

      // Both tools are one rule: a date one takes, the other takes.
      assert.equal(
        newReturnRefused,
        schedule1ARefused,
        `${JSON.stringify(candidate)}: crow_tax_new_return refused=${newReturnRefused}, ` +
          `crow_tax_set_schedule_1a refused=${schedule1ARefused}\n` +
          `new_return: ${textOf(viaNewReturn)}\nschedule_1a: ${textOf(viaSchedule1A)}`
      );

      // And the shared rule is the ISO calendar date: the two real dates are
      // taken, the other six are refused.
      assert.equal(newReturnRefused, !REAL_DOBS.includes(candidate), `${JSON.stringify(candidate)}`);
    }
  });
});

// --- One W-2, one person ----------------------------------------------------

describe("T1c follow-ups — a shared W-2 owner is a question, not a schema error", () => {
  let server;
  let db;

  const DOCS_DDL = `CREATE TABLE IF NOT EXISTS tax_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    doc_type TEXT NOT NULL,
    owner TEXT DEFAULT 'taxpayer',
    file_path TEXT NOT NULL,
    status TEXT DEFAULT 'uploaded',
    return_id TEXT,
    extracted_data TEXT,
    confidence TEXT,
    warnings TEXT,
    uploaded_at TEXT DEFAULT (datetime('now')),
    ingested_at TEXT,
    doc_mac TEXT
  );`;

  async function callTool(toolName, params) {
    const tool = server._registeredTools[toolName];
    if (!tool) {
      throw new Error(`Tool ${toolName} not found. Available: ${Object.keys(server._registeredTools).join(", ")}`);
    }
    return tool.handler(params, {});
  }

  // One document row in the state the panel leaves it in, with the figures
  // sealed the way the panel stores them.
  async function insertDocument({ docType, owner, filename, data, uploadedAt }) {
    const keyring = await getKeyring(db, { key: process.env.CROW_TAX_ENCRYPTION_KEY });
    await db.execute({
      sql: `INSERT INTO tax_documents (filename, doc_type, owner, file_path, status, uploaded_at)
            VALUES (?, ?, ?, ?, 'confirmed', ?)`,
      args: [filename, docType, owner, `${filename}.enc`, uploadedAt],
    });
    // The figures are sealed under the row's own label, which needs the id it was given, and
    // so are the row's own status, owner and type.
    const inserted = await db.execute({ sql: "SELECT last_insert_rowid() as id", args: [] });
    const id = inserted.rows[0].id;
    await db.execute({
      sql: "UPDATE tax_documents SET extracted_data = ?, doc_mac = ? WHERE id = ?",
      args: [
        await sealJson(keyring, data, aadFor("tax_documents", "extracted_data", id)),
        documentMac(keyring, { id, status: "confirmed", owner, doc_type: docType }),
        id,
      ],
    });
  }

  function w2Data({ employer, wages, employeeName = "C Sample" }) {
    return {
      employeeName,
      employeeSsn: "000000000",
      employer,
      wages,
      federalWithheld: 0,
      ssWages: wages,
      ssTaxWithheld: 0,
      medicareWages: wages,
      medicareTaxWithheld: 0,
      code12: [],
    };
  }

  async function resetTables() {
    await db.execute({ sql: "DELETE FROM tax_documents", args: [] });
    await db.execute({ sql: "DELETE FROM tax_returns", args: [] });
  }

  async function countReturns() {
    const counted = await db.execute({ sql: "SELECT COUNT(*) AS n FROM tax_returns", args: [] });
    return Number(counted.rows[0].n);
  }

  function prepare(overrides = {}) {
    return callTool("crow_tax_prepare_from_documents", {
      tax_year: 2025,
      filing_status: "mfj",
      taxpayer_name: "A Sample",
      taxpayer_ssn: "000000000",
      taxpayer_dob: "1970-01-01",
      spouse_name: "B Sample",
      spouse_ssn: "000000001",
      spouse_dob: "1972-02-02",
      ...overrides,
    });
  }

  before(async () => {
    db = createDbClient(DOCS_DB);
    await initTaxTables(db);
    await db.execute(DOCS_DDL);
    server = createTaxServer(DOCS_DB);
  });

  after(() => {
    try { rmSync(DOCS_TMP, { recursive: true, force: true }); } catch {}
  });

  it("test_joint_w2_asks_user_to_choose_owner", async () => {
    // A W-2 the document row tags as shared, next to a W-2 that is the
    // taxpayer's own. The uploaded_at values fix the order the rows are read in.
    await resetTables();
    await insertDocument({
      docType: "w2",
      owner: "joint",
      filename: "w2-joint.pdf",
      data: w2Data({ employer: "Sample Employer", wages: 50000 }),
      uploadedAt: "2025-01-01 00:00:00",
    });
    await insertDocument({
      docType: "w2",
      owner: "taxpayer",
      filename: "w2-taxpayer.pdf",
      data: w2Data({ employer: "Second Sample Employer", wages: 40000 }),
      uploadedAt: "2025-01-02 00:00:00",
    });

    const asked = await prepare();
    assert.equal(asked.isError, true, textOf(asked));
    const text = textOf(asked);

    // The question names the W-2 it is about, by file or by employer.
    assert.ok(
      text.includes("w2-joint.pdf") || text.includes("Sample Employer"),
      `the question should name the W-2: ${text}`
    );

    // It says which form is at stake and asks which of the two people it is.
    assert.match(text, /W-2/);
    assert.match(text, /Taxpayer or Spouse/i);

    // No schema wording: no validator name, no enum name, no enum message, no
    // JSON of the offending value.
    assert.doesNotMatch(text, /zod/i);
    assert.doesNotMatch(text, /invalid_enum/i);
    assert.doesNotMatch(text, /Invalid enum/i);
    assert.doesNotMatch(text, /owner\s*:\s*(invalid|expected)/i);
    assert.doesNotMatch(text, /[{}]/);

    // Nothing is saved while the question is open.
    assert.equal(await countReturns(), 0, text);

    // A document that may belong to both people raises no such question, and a
    // W-2 tagged for either person is taken as it stands.
    await resetTables();
    await insertDocument({
      docType: "w2",
      owner: "taxpayer",
      filename: "w2-taxpayer.pdf",
      data: w2Data({ employer: "Sample Employer", wages: 50000 }),
      uploadedAt: "2025-01-01 00:00:00",
    });
    await insertDocument({
      docType: "w2",
      owner: "spouse",
      filename: "w2-spouse.pdf",
      data: w2Data({ employer: "Second Sample Employer", wages: 30000, employeeName: "B Sample" }),
      uploadedAt: "2025-01-02 00:00:00",
    });
    await insertDocument({
      docType: "1099-int",
      owner: "joint",
      filename: "1099-int-joint.pdf",
      data: { payer: "Sample Bank", interest: 250, federalWithheld: 0 },
      uploadedAt: "2025-01-03 00:00:00",
    });

    const withJointInterest = await prepare();
    assert.ok(!withJointInterest.isError, textOf(withJointInterest));
    const withJointMatch = textOf(withJointInterest).match(/Created return (\S+)/);
    assert.ok(withJointMatch, textOf(withJointInterest));
    const withJointStored = await readStoredReturn(db, withJointMatch[1]);
    assert.deepEqual(withJointStored.w2s.map(w => w.owner), ["taxpayer", "spouse"]);

    // The two person-owned W-2s on their own: the call goes through.
    await resetTables();
    await insertDocument({
      docType: "w2",
      owner: "taxpayer",
      filename: "w2-taxpayer.pdf",
      data: w2Data({ employer: "Sample Employer", wages: 50000 }),
      uploadedAt: "2025-01-01 00:00:00",
    });
    await insertDocument({
      docType: "w2",
      owner: "spouse",
      filename: "w2-spouse.pdf",
      data: w2Data({ employer: "Second Sample Employer", wages: 30000, employeeName: "B Sample" }),
      uploadedAt: "2025-01-02 00:00:00",
    });

    const prepared = await prepare();
    assert.ok(!prepared.isError, textOf(prepared));
    const createdMatch = textOf(prepared).match(/Created return (\S+)/);
    assert.ok(createdMatch, textOf(prepared));
    const stored = await readStoredReturn(db, createdMatch[1]);
    assert.deepEqual(stored.w2s.map(w => w.owner), ["taxpayer", "spouse"]);
    assert.equal(stored.w2s.reduce((sum, w) => sum + w.wages, 0), 80000);
  });
});