/**
 * Crow Tax MCP Server
 *
 * Factory function: createTaxServer(dbPath?, options?)
 * Provides the tax return tools (add/set/calculate/forms/filed/backups/purge).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { createDbClient } from "./db.js";
import { initTaxTables } from "./init-tables.js";
import { TaxKeyError } from "./crypto.js";
import {
  aadFor,
  dataHashOf,
  deleteOutputs,
  getKeyring,
  isAtRestError,
  legacyTaxDocsDir,
  atRestPassDone,
  migrateAtRest,
  nextReturnStatusVersion,
  openJson,
  openReturnResult,
  readStatusRow,
  readVerifiedReturn,
  recordReturnStatusVersion,
  requireStatusWrite,
  RESULT_DATA_MISMATCH_CODE,
  returnStatusMac,
  returnStatusVersionOf,
  sealJson,
  taxDocsDir,
  taxOutputDir,
  verifiedDocument,
  withSecureDelete,
  writeEncryptedOutput,
} from "./at-rest.js";
import { maskResult } from "./mask.js";
import { makeFilingPacket, packetSummaryText } from "./packet.js";
import { ledgerDigest, migrateLedger, readLedger, recalculateNeeded } from "./ledger-db.js";
import { FILED_MESSAGE, ensureFilingSchema, markFiled, undoMarkFiled } from "./filing.js";
import { setCapitalGainsSource } from "./gains-source.js";
import {
  addAccount, cancelImport, choicesFromRefs, confirmImport, describeReview, describeStatus, fixBasis,
  previewImport, resolveHousehold, reviewLedger,
} from "./import-flow.js";
import { deleteBackup, listBackups, rotationNotice } from "./backups.js";
import { ACCOUNT_TYPES, DEFAULT_HOUSEHOLD, OWNERS } from "../engine/ledger-schema.js";
import { processReturn, loadTables, getFormLines, getAllFormLines, requiredForms, validate, FORM_REGISTRY } from "../engine/index.js";
import { IsoDate, Vin } from "../engine/schema.js";

// A 2026 W-2 already carries qualified tips in box 12 code TP, so the tool says
// in its own words not to type them in a second time.
const TIPS_BOX12_NOTE =
  "Tips already on a W-2 (box 12 code TP) are counted automatically: do not enter them again by hand.";

// A fresh date-of-birth schema for every field that takes one. A tool's published
// schema is built once, and zod's JSON-schema output turns a second reference to
// the same schema object into a `$ref`, which the grammar a local model is
// constrained by cannot use: so each field gets its own instance, and the rule
// (and its wording) still comes from engine/schema.js's IsoDate.
function isoDate() {
  return z.string().superRefine((value, ctx) => {
    const check = IsoDate.safeParse(value);
    if (check.success) return;
    for (const issue of check.error.issues) ctx.addIssue({ code: "custom", message: issue.message });
  });
}

// One date-of-birth rule for the tools that take one: the shape declares an ISO
// calendar date, and the handler checks the same thing again so a caller that
// reaches the handler directly gets the same plain message, field named first.
function dobProblem(params) {
  for (const [field, value] of [["taxpayer_dob", params.taxpayer_dob], ["spouse_dob", params.spouse_dob]]) {
    if (value === undefined) continue;
    const check = IsoDate.safeParse(value);
    if (!check.success) return `${field}: ${check.error.issues.map(i => i.message).join("; ")}`;
  }
  return null;
}

function genReturnId() {
  const ts = new Date().toISOString().replace(/[-T:.Z]/g, "").slice(0, 14);
  const rand = randomBytes(3).toString("hex");
  return `tr-${ts}-${rand}`;
}

function getEncryptionKey() {
  const key = process.env.CROW_TAX_ENCRYPTION_KEY;
  if (!key) throw new TaxKeyError("CROW_TAX_ENCRYPTION_KEY not set. Required for PII encryption.");
  return key;
}

function getPreviousKey() {
  return process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS || "";
}

function keyringFor(db) {
  return getKeyring(db, { key: getEncryptionKey(), previous: getPreviousKey() });
}

/**
 * What the two tools that make forms answer when the saved result is not the one the
 * ledger would give now: no form is made from figures nobody can call current.
 */
const STALE_RESULT_MESSAGE =
  "The saved result is out of date or missing: run crow_tax_calculate again before making forms.";

/**
 * What a tool says about a stored result the ledger has moved past. `true` is a result
 * calculated from a different ledger; "unknown" is one stored before the ledger kept
 * digests, which nothing can call either fresh or out of date.
 */
function recalculateNote(ret) {
  if (ret.recalculateNeeded === true) {
    return "The ledger has changed since this result was calculated: recalculate to be sure the return reflects it.";
  }
  if (ret.recalculateNeeded === "unknown") {
    return "This result was calculated before the ledger kept digests: recalculate to be sure.";
  }
  return null;
}

/** Whether a table is there at all (a database without the ledger has none of its tables). */
async function tableExists(db, name) {
  try {
    const rows = (await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      args: [name],
    })).rows;
    return rows.length > 0;
  } catch {
    return false;
  }
}

/** A size in plain words, for a backup listing. */
function sizeText(bytes) {
  const count = Number(bytes) || 0;
  if (count >= 1024 * 1024) return `${(count / (1024 * 1024)).toFixed(1)} MB`;
  if (count >= 1024) return `${Math.round(count / 1024)} KB`;
  return `${count} bytes`;
}

/**
 * Say which backups the passphrase that has just been replaced sealed, so they can be
 * deleted when nothing needs them. Never throws: this is a word to the person, not part of
 * the pass.
 */
async function warnAboutOldKeyBackups(db, keyring, warn) {
  try {
    const notice = rotationNotice(await listBackups(db, keyring));
    if (notice.show && typeof warn === "function") warn(notice.message);
  } catch {
    // Nothing to list, or nothing that can be said about it.
  }
}

/**
 * Re-encrypt every return that only `previous` opens with `current`. A row neither key opens
 * is left as it is. Returns the number of rows moved. After a pass that ran, the backups
 * the replaced passphrase sealed are named through `warn`.
 */
export async function reencryptToCurrentKey(db, current, previous, { warn = (message) => console.error(message) } = {}) {
  if (!current || !previous || current === previous) return 0;
  let keyring;
  let moved;
  try {
    keyring = await getKeyring(db, { key: current, previous });
    const pass = await migrateAtRest(db, keyring, { log: () => {} });
    moved = pass.moved;
  } catch {
    return 0;
  }
  await warnAboutOldKeyBackups(db, keyring, warn);
  return moved;
}

export function createTaxServer(dbPath, options = {}) {
  const server = new McpServer(
    { name: "crow-tax", version: "1.0.0" },
    options.instructions ? { instructions: options.instructions } : undefined
  );

  const db = createDbClient(dbPath);

  // Every tool answers a record it cannot open in plain words instead of throwing.
  const registerTool = server.tool.bind(server);
  server.tool = (name, description, shape, handler) =>
    registerTool(name, description, shape, async (params, extra) => {
      try {
        return maskResult(await handler(params, extra));
      } catch (err) {
        // The error text can carry what the person typed (an SSN in a return id, say): it is
        // answered, masked, as an error result instead of being rethrown.
        const message = isAtRestError(err) ? err.message : `Error: ${String(err?.message ?? err)}`;
        return maskResult({ isError: true, content: [{ type: "text", text: message }] });
      }
    });

  // At start, in one chain: the at-rest pass (plain values an older release left behind
  // are sealed, values sealed with the previous passphrase move to the current one, and so
  // do generated forms and uploaded documents), then the ledger migration, which takes a
  // safety backup of the whole database before it changes anything. A row nothing opens is
  // reported and left untouched.
  //
  // `server.ledgerReady` settles with what the ledger part came to: true when its tables
  // are there, false when the migration could not run. A failed migration never takes the
  // returns with it — they stay readable and saveable, without a ledger.
  let ledgerIsReady = false;
  let settleLedger;
  server.ledgerReady = new Promise((resolve) => { settleLedger = resolve; });

  (async () => {
    let keyring = null;
    try {
      const key = getEncryptionKey();
      keyring = await getKeyring(db, { key, previous: getPreviousKey() });
      const pass = await migrateAtRest(db, keyring, {
        outputDir: taxOutputDir(),
        docsDirs: [taxDocsDir(), legacyTaxDocsDir()],
        // The one process allowed to rebuild the database file (VACUUM): never the gateway.
        scrub: true,
        // stdout carries the MCP stream: diagnostics go to stderr.
        log: (line) => console.error(line),
      });
      for (const message of pass.errors) console.warn(`[tax] ${message}`);
      // A passphrase change is in flight: the backups the replaced one sealed are worth
      // naming now, while the person who changed it is looking.
      if (keyring.previousKey) await warnAboutOldKeyBackups(db, keyring, (message) => console.error(message));
    } catch (err) {
      console.error(`[tax] at-rest pass could not run: ${err.message}`);
    }

    try {
      // L4: no ledger migration (and no safety backup) while plaintext is still unsealed.
      if (!(await atRestPassDone(db, keyring))) throw new Error("the at-rest pass has not finished");
      const ledgerKeyring = keyring ?? await keyringFor(db);
      await migrateLedger(db, ledgerKeyring, {
        // stdout carries the MCP stream: diagnostics go to stderr.
        log: (line) => console.error(line),
        backupDir: process.env.CROW_TAX_LEDGER_BACKUP_DIR || undefined,
      });
      ledgerIsReady = true;
      settleLedger(true);
    } catch (err) {
      ledgerIsReady = false;
      console.error(`[tax] ledger migration could not run: ${err.message}`);
      settleLedger(false);
    }

    // The filed-return columns and the log: made here for a database that predates them,
    // and never fatal. Nothing waits on it — marking a return filed makes them too.
    try {
      await ensureFilingSchema(db);
    } catch (err) {
      console.error(`[tax] the filed-return columns could not be made: ${err.message}`);
    }
  })();

  /** The household a return belongs to, "default" for one that is not stored yet. The answer
   * comes from the row only through its status seal (`readVerifiedReturn`): a household changed
   * under the return is refused here, because the ledger that would be read for it is a
   * different household's. */
  async function householdOf(id) {
    if (!ledgerIsReady) return DEFAULT_HOUSEHOLD;
    const verified = await readVerifiedReturn(db, await keyringFor(db), id);
    return verified ? verified.householdId : DEFAULT_HOUSEHOLD;
  }

  /**
   * The household's ledger, in the shape a calculation reads, for the return in hand:
   * `ledger` is null on a database whose ledger tables are not there, and `error` says what
   * went wrong when the ledger is there but cannot be read — a calculation is then refused
   * rather than worked out from a different set of records than the household's own.
   */
  async function householdLedger(householdId) {
    if (!ledgerIsReady) return { ledger: null };
    try {
      const keyring = await keyringFor(db);
      return { ledger: await readLedger(db, keyring, { householdId }) };
    } catch (err) {
      return { error: `The household's ledger could not be read: ${err.message}` };
    }
  }

  // Helper: load return from DB. Each column is bound to its own label; a record nothing
  // opens throws, and the tool answers it plainly. Along with the row: its household, its
  // status and whether the ledger has moved on since the result was calculated — true, false,
  // or "unknown" for a result stored before the ledger kept digests.
  //
  // A saved result whose data hash does not match the data saved beside it is not damage here:
  // it is "no saved result, recalculate", so the tools that repair a return (the calculation
  // starts by loading it) can still open it. Every reader that SHOWS the figures — the forms,
  // the PDFs, the filing packet, the panel — reads through `openReturnResult` and still refuses
  // it until it is recalculated.
  async function loadReturn(id) {
    await server.ledgerReady;
    const keyring = await keyringFor(db);
    // The row comes through its own seal: the household and the status are read only as the
    // seal holds them, and the saved result only when it belongs to the data saved beside it.
    const verified = await readVerifiedReturn(db, keyring, id, ["*"]);
    if (!verified) return null;
    const r = verified.row;
    let result = null;
    let unboundResult = false;
    try {
      result = await openReturnResult(keyring, r);
    } catch (err) {
      if (err?.code !== RESULT_DATA_MISMATCH_CODE) throw err;
      // A result worked out from other data is left exactly as it is until the recalculation
      // that replaces it: nothing here invents figures, and nothing here blocks the repair.
      unboundResult = true;
    }
    const householdId = verified.householdId;
    let stale = unboundResult;
    if (ledgerIsReady && result) {
      const digest = await ledgerDigest(db, keyring, householdId, Number(r.tax_year));
      stale = recalculateNeeded(result, digest);
    }
    return {
      ...r,
      householdId,
      status: verified.status,
      data: await openJson(keyring, r.data, aadFor("tax_returns", "data", r.id)),
      result,
      recalculateNeeded: stale,
    };
  }

  // The filed-return columns are made once per database per process, before the first write
  // that needs the status seal's column.
  const filingSchemaReady = new WeakSet();
  async function ensureFilingSchemaOnce() {
    if (filingSchemaReady.has(db)) return;
    await ensureFilingSchema(db);
    filingSchemaReady.add(db);
  }

  // Helper: save return to DB (both columns sealed, each under the return's own label; a
  // save also moves a row written by an older release to the current key). A return marked
  // filed is frozen: nothing about it is written. The status it carries is sealed with the
  // rest, so it is read back through that seal. The stored result carries the digest of
  // the ledger it was calculated from, so a later ledger change reads as a stale result.
  //
  // The status pair is written under a compare-and-swap on the version this save read, and the
  // protection record's anchor is moved only once that write has landed: a save that loses a
  // race (or that throws before the write) leaves both the row and the record exactly as they
  // were, instead of an anchor nothing can be read under.
  async function saveReturn(id, taxReturn, result, status) {
    await server.ledgerReady;
    const keyring = await keyringFor(db);
    // The status seal's column, on a database that predates it.
    await ensureFilingSchemaOnce();
    const previous = await readVerifiedReturn(db, keyring, id);
    if (previous?.status === "filed") {
      throw new Error(FILED_MESSAGE);
    }
    const previousVersion = previous ? returnStatusVersionOf(previous.row) : 0;
    const household = previous ? previous.householdId : DEFAULT_HOUSEHOLD;
    const version = nextReturnStatusVersion(keyring, id, previousVersion);
    let toStore = result;
    if (result && ledgerIsReady) {
      const digest = await ledgerDigest(db, keyring, household, taxReturn?.taxYear);
      toStore = { ...result, ledgerDigest: digest };
    }
    const sealedData = await sealJson(keyring, taxReturn, aadFor("tax_returns", "data", id));
    // The saved result says which sealed data it was worked out from, inside its own seal, so a
    // result of an earlier version of the return is never shown beside today's figures.
    if (toStore) toStore = { ...toStore, dataHash: dataHashOf(sealedData) };
    const sealedResult = await sealJson(keyring, toStore, aadFor("tax_returns", "result", id));
    const sealedStatus = returnStatusMac(keyring, id, status, household, version);
    const written = await db.execute({
      sql: `INSERT INTO tax_returns (id, tax_year, filing_status, data, result, status, status_mac, status_v, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(id) DO UPDATE SET data = ?, result = ?, status = ?, status_mac = ?, status_v = ?, updated_at = datetime('now')
            WHERE tax_returns.status_v = ?`,
      args: [id, taxReturn.taxYear, taxReturn.filingStatus, sealedData, sealedResult, status, sealedStatus, version,
             sealedData, sealedResult, status, sealedStatus, version, previousVersion],
    });
    requireStatusWrite(written);
    recordReturnStatusVersion(keyring, id, version);
  }

  // Helper: list active returns
  async function getActiveReturn() {
    const rows = await db.execute({
      sql: "SELECT id, tax_year, filing_status, status, updated_at FROM tax_returns WHERE status != 'purged' ORDER BY updated_at DESC LIMIT 1",
      args: [],
    });
    return rows.rows[0] || null;
  }

  // --- crow_tax_prepare_from_documents ---
  server.tool(
    "crow_tax_prepare_from_documents",
    "One-step tax return preparation: creates a return from ALL confirmed documents uploaded through the Tax Filing panel. Automatically adds W-2s, 1099s, 1098s, and calculates. SSNs and names are auto-filled from W-2 documents when available — only ask the user for filing_status and tax_year.",
    {
      tax_year: z.number().describe("Tax year (e.g. 2025)"),
      filing_status: z.enum(["single", "mfj", "mfs", "hoh", "qw"]).describe("Filing status"),
      taxpayer_name: z.string().optional().describe("Auto-filled from first W-2 if not provided"),
      taxpayer_ssn: z.string().optional().describe("Auto-filled from first W-2 if not provided"),
      taxpayer_dob: isoDate().optional().describe("Taxpayer date of birth (YYYY-MM-DD)"),
      spouse_name: z.string().optional().describe("Auto-filled from second W-2 if MFJ"),
      spouse_ssn: z.string().optional().describe("Auto-filled from second W-2 if MFJ"),
      spouse_dob: isoDate().optional().describe("Spouse date of birth (YYYY-MM-DD)"),
    },
    async (params) => {
      try {
        // The dates are checked here as well as in the shape: a caller that
        // reaches the handler directly gets the same plain message.
        const dobText = dobProblem(params);
        if (dobText) return { isError: true, content: [{ type: "text", text: dobText }] };

        // 1. Get confirmed documents
        const docs = await db.execute({
          sql: "SELECT * FROM tax_documents WHERE status = 'confirmed' ORDER BY uploaded_at",
          args: [],
        });
        if (docs.rows.length === 0) {
          return { content: [{ type: "text", text: "No confirmed documents found. Upload and confirm documents in the Tax Filing panel first." }], isError: true };
        }

        // 1b. Auto-fill SSN and names from W-2 documents, using owner tags
        const keyring = await keyringFor(db);
        // Every row this is worked out from is read through its own seal first: a document
        // whose status or owner was changed by hand is not taken as confirmed.
        for (const d of docs.rows) {
          try {
            verifiedDocument(keyring, d);
          } catch (err) {
            return { isError: true, content: [{ type: "text", text: err.message }] };
          }
        }
        const parsedDocs = [];
        for (const d of docs.rows) {
          parsedDocs.push({
            ...d,
            data: d.extracted_data
              ? await openJson(keyring, d.extracted_data, aadFor("tax_documents", "extracted_data", d.id))
              : null,
            owner: d.owner || "taxpayer",
          });
        }
        // A W-2 belongs to one person. A row tagged as shared is a question for
        // the user, asked before a return exists, not something to file under a
        // guess. Other document types may belong to both people.
        const sharedW2 = parsedDocs.find(d => d.doc_type === "w2" && d.owner === "joint");
        if (sharedW2) {
          const employer = sharedW2.data?.employer;
          const named = `The W-2${sharedW2.filename ? ` "${sharedW2.filename}"` : ""}` +
            `${employer ? ` from ${employer}` : ""}`;
          return {
            isError: true,
            content: [{
              type: "text",
              text: `${named} is marked as shared, but a W-2 belongs to one person. ` +
                "Crow needs you to choose Taxpayer or Spouse for this W-2 in the Tax Filing panel: " +
                "open the Documents tab, set the owner on that W-2, and confirm it again. Nothing was saved.",
            }],
          };
        }

        const taxpayerW2 = parsedDocs.find(d => d.doc_type === "w2" && d.owner === "taxpayer")?.data || {};
        const spouseW2 = parsedDocs.find(d => d.doc_type === "w2" && d.owner === "spouse")?.data || {};
        // Fallback: if no owner tags, use first/second W-2
        const w2Docs = parsedDocs.filter(d => d.doc_type === "w2" && d.data);
        const w2_1 = taxpayerW2.employeeName ? taxpayerW2 : (w2Docs[0]?.data || {});
        const w2_2 = spouseW2.employeeName ? spouseW2 : (w2Docs[1]?.data || {});

        const taxpayerName = params.taxpayer_name || w2_1.employeeName || "Unknown";
        const taxpayerSsn = params.taxpayer_ssn || (w2_1.employeeSsn || "").replace(/-/g, "") || "000000000";
        const spouseName = params.spouse_name || (params.filing_status === "mfj" ? (w2_2.employeeName || "") : "");
        const spouseSsn = params.spouse_ssn || (params.filing_status === "mfj" ? (w2_2.employeeSsn || "").replace(/-/g, "") : "");

        // 2. Create the return
        const id = genReturnId();
        const taxReturn = {
          taxYear: params.tax_year,
          filingStatus: params.filing_status,
          taxpayer: { name: taxpayerName, ssn: taxpayerSsn, dateOfBirth: params.taxpayer_dob },
          dependents: [],
          w2s: [],
          income1099: { sa: [], int: [], div: [], nec: [], g: [], misc: [] },
          deductions: { educatorExpenses: [] },
          educationCredits: [],
          capitalGains: [],
          specialSituations: {},
        };
        if (spouseName) {
          taxReturn.spouse = { name: spouseName, ssn: spouseSsn, dateOfBirth: params.spouse_dob };
        }

        const log = [`Created return ${id} (${params.tax_year} ${params.filing_status.toUpperCase()})`];

        // 3. Add each confirmed document
        for (const doc of docs.rows) {
          const data = await openJson(keyring, doc.extracted_data, aadFor("tax_documents", "extracted_data", doc.id));
          if (!data) continue;

          if (doc.doc_type === "w2") {
            taxReturn.w2s.push({
              employer: data.employer || "Unknown",
              wages: data.wages || 0,
              federalWithheld: data.federalWithheld || 0,
              ssWages: data.ssWages || 0,
              ssTaxWithheld: data.ssTaxWithheld || 0,
              medicareWages: data.medicareWages || 0,
              medicareTaxWithheld: data.medicareTaxWithheld || 0,
              stateWages: data.stateWages || 0,
              stateWithheld: data.stateWithheld || 0,
              code12: data.code12 || [],
              box14a: data.box14a || [],
              box14b: data.box14b || "",
              owner: doc.owner || "taxpayer",
              isStatutoryEmployee: false,
            });
            log.push(`  Added W-2: ${data.employer} ($${(data.wages || 0).toFixed(2)})`);
          } else if (doc.doc_type === "1099-sa") {
            taxReturn.income1099.sa.push({
              payer: data.payer || "Unknown",
              grossDistribution: data.grossDistribution || 0,
              distributionCode: data.distributionCode || 1,
              hsaOrMsa: "hsa",
            });
            log.push(`  Added 1099-SA: $${(data.grossDistribution || 0).toFixed(2)}`);
          } else if (doc.doc_type === "1098-t") {
            taxReturn.educationCredits.push({
              studentName: data.studentName || params.taxpayer_name,
              institution: data.institution || "Unknown",
              tuitionPaid: data.tuitionPaid || 0,
              scholarships: data.scholarships || 0,
              isGraduate: data.isGraduate || false,
              isHalfTime: data.isHalfTime !== false,
              yearsClaimedAotc: data.yearsClaimedAotc || 0,
              felonyDrugConviction: false,
            });
            const creditType = data.isGraduate ? "LLC (graduate)" : "AOTC (undergraduate)";
            log.push(`  Added 1098-T: ${data.institution} ($${(data.tuitionPaid || 0).toFixed(2)}) → ${creditType}`);
          } else if (doc.doc_type === "1098-e") {
            taxReturn.deductions.studentLoanInterest = (taxReturn.deductions.studentLoanInterest || 0) + (data.interest || 0);
            log.push(`  Added 1098-E: $${(data.interest || 0).toFixed(2)} student loan interest`);
          }
        }

        // 3b. Auto-configure HSA if 1099-SA was added
        const hsaDist = taxReturn.income1099.sa.reduce((s, sa) => s + (sa.grossDistribution || 0), 0);
        if (hsaDist > 0) {
          // Find employer HSA contributions from W-2 code W
          let employerHsa = 0;
          for (const w2 of taxReturn.w2s) {
            for (const c of w2.code12 || []) {
              if (c.code === "W") employerHsa += c.amount;
            }
          }
          taxReturn.hsa = {
            coverageType: "self", // Default — user can change to "family" later
            employerContributions: employerHsa,
            personalContributions: 0,
            distributions: hsaDist,
            qualifiedExpenses: hsaDist, // Assume all qualified — user confirmed via documents
            distributionCode: 1,
            monthsCovered: 12,
            hadHdhpFullYear: true,
            catchUp55: false,
          };
          log.push(`  Auto-configured HSA: employer $${employerHsa.toFixed(2)}, distributions $${hsaDist.toFixed(2)} (all qualified)`);
        }

        // 4. Calculate from the return and the household's ledger
        await saveReturn(id, taxReturn, null, "draft");
        const book = await householdLedger(await householdOf(id));
        if (book.error) {
          return { isError: true, content: [{ type: "text", text: book.error }] };
        }
        const { result, forms, warnings, errors } = processReturn(taxReturn, { ledger: book.ledger });

        if (result) {
          await saveReturn(id, taxReturn, result, errors.length > 0 ? "draft" : "calculated");

          log.push("", "=== Calculation Result ===",
            `Total income:    $${result.income.totalIncome.toFixed(2)}`,
            `AGI:             $${result.agi.toFixed(2)}`,
            `Deduction:       $${result.deduction.chosen.toFixed(2)} (${result.deduction.usesItemized ? "itemized" : "standard"})`,
            `Taxable income:  $${result.taxableIncome.toFixed(2)}`,
            `Tax:             $${result.tax.bracketTax.toFixed(2)}`,
            `Credits:         $${result.credits.totalCredits.toFixed(2)}`,
            `Total tax:       $${result.result.totalTax.toFixed(2)}`,
            `Payments:        $${result.payments.totalPayments.toFixed(2)}`,
            result.result.refundOrOwed >= 0
              ? `REFUND:          $${result.result.refundOrOwed.toFixed(2)}`
              : `AMOUNT OWED:     $${Math.abs(result.result.refundOrOwed).toFixed(2)}`,
            `Required forms:  ${Object.keys(forms).join(", ")}`,
          );

          if (warnings.length > 0) {
            log.push("", "Warnings:", ...warnings.map(w => `  - ${w}`));
          }

          log.push("", "IMPORTANT — verify with the user before generating PDFs:",
            "  1. Education credit: Ask 'What type of program are you enrolled in?' (undergraduate degree, graduate degree, professional certificate, trade/vocational program). Undergraduate = AOTC eligible. Graduate/professional/trade = LLC only.",
            "     To fix: crow_tax_add_education_credit with is_graduate=true for non-undergraduate (replaces existing)",
            "  2. Educator expenses: ask who is an educator (NOT assumed from employer name)",
            "     To add: crow_tax_add_deduction with type='educator'",
            "  3. HSA coverage: self or family? (currently set to self)",
            "     To fix: crow_tax_set_hsa",
            "  4. Special situations: 6013(h) election for nonresident spouse?",
            "     To add: crow_tax_set_special",
            "  Do NOT re-add W-2s, 1099s, or 1098-E — already included.",
          );
        } else {
          log.push("", "Calculation failed:", ...errors.map(e => `  - ${e}`));
        }

        return { content: [{ type: "text", text: log.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Preparation failed: ${err.message}` }], isError: true };
      }
    }
  );

  // --- crow_tax_get_documents ---
  server.tool(
    "crow_tax_get_documents",
    "List all uploaded and confirmed tax documents. Returns extracted data from W-2s, 1099s, 1098s that have been uploaded through the Tax Filing panel. Use this to find documents before creating a return.",
    {},
    async () => {
      try {
        const docs = await db.execute({
          sql: "SELECT id, filename, doc_type, owner, status, doc_mac, extracted_data, uploaded_at FROM tax_documents ORDER BY uploaded_at DESC",
          args: [],
        });

        if (docs.rows.length === 0) {
          return { content: [{ type: "text", text: "No tax documents found. Upload documents through the Tax Filing panel (Documents tab) first." }] };
        }

        const keyring = await keyringFor(db);
        const results = [];
        for (const d of docs.rows) {
          // The status and the owner are what the answer is about, so they are checked first.
          verifiedDocument(keyring, d);
          results.push({
            id: d.id,
            filename: d.filename,
            type: d.doc_type,
            status: d.status,
            data: await openJson(keyring, d.extracted_data, aadFor("tax_documents", "extracted_data", d.id)),
          });
        }

        const confirmed = results.filter((d) => d.status === "confirmed");
        const pending = results.filter((d) => d.status !== "confirmed");

        const lines = [
          `Found ${results.length} document(s): ${confirmed.length} confirmed, ${pending.length} pending`,
          "",
        ];

        for (const doc of results) {
          lines.push(`--- ${doc.filename} (${doc.type}) [${doc.status}] ---`);
          if (doc.data) {
            for (const [k, v] of Object.entries(doc.data)) {
              if (v === 0 || v === "" || v === null || v === false) continue;
              if (Array.isArray(v) && v.length === 0) continue;
              const display = typeof v === "number" ? `$${v.toFixed(2)}` : (Array.isArray(v) ? v.map(x => `${x.code}:$${x.amount}`).join(", ") : String(v));
              lines.push(`  ${k}: ${display}`);
            }
          }
          lines.push("");
        }

        if (confirmed.length > 0) {
          lines.push("To create a return from these documents, use crow_tax_new_return, then add each document with crow_tax_add_w2, crow_tax_add_1099, etc.");
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    }
  );

  // --- crow_tax_new_return ---
  server.tool(
    "crow_tax_new_return",
    "Create a new tax return for a given year and filing status.",
    {
      tax_year: z.number().describe("Tax year (e.g. 2025)"),
      filing_status: z.enum(["single", "mfj", "mfs", "hoh", "qw"]).describe("Filing status"),
      taxpayer_name: z.string().describe("Taxpayer full name"),
      taxpayer_ssn: z.string().describe("Taxpayer SSN (9 digits)"),
      taxpayer_dob: isoDate().optional().describe("Taxpayer date of birth (YYYY-MM-DD)"),
      spouse_name: z.string().optional().describe("Spouse name (required for MFJ/MFS)"),
      spouse_ssn: z.string().optional().describe("Spouse SSN"),
      spouse_dob: isoDate().optional().describe("Spouse date of birth (YYYY-MM-DD)"),
    },
    async (params) => {
      // Nothing is created or saved until both dates are real calendar dates.
      const dobText = dobProblem(params);
      if (dobText) return { isError: true, content: [{ type: "text", text: dobText }] };

      const id = genReturnId();
      const taxReturn = {
        taxYear: params.tax_year,
        filingStatus: params.filing_status,
        taxpayer: { name: params.taxpayer_name, ssn: params.taxpayer_ssn, dateOfBirth: params.taxpayer_dob },
        dependents: [],
        w2s: [],
        income1099: { sa: [], int: [], div: [], nec: [], g: [], misc: [] },
        deductions: { educatorExpenses: [] },
        capitalGains: [],
        specialSituations: {},
      };
      if (params.spouse_name) {
        taxReturn.spouse = { name: params.spouse_name, ssn: params.spouse_ssn, dateOfBirth: params.spouse_dob };
      }
      await saveReturn(id, taxReturn, null, "draft");
      return { content: [{ type: "text", text: `Tax return created.\nID: ${id}\nYear: ${params.tax_year}\nFiling status: ${params.filing_status}\nStatus: draft\n\nUse crow_tax_add_w2, crow_tax_add_1099, etc. to add documents.` }] };
    }
  );

  // --- crow_tax_add_w2 ---
  server.tool(
    "crow_tax_add_w2",
    "Add a W-2 wage statement to the return.",
    {
      return_id: z.string().describe("Tax return ID"),
      employer: z.string(),
      wages: z.number().describe("Box 1: Wages"),
      federal_withheld: z.number().describe("Box 2: Federal tax withheld"),
      ss_wages: z.number().describe("Box 3: SS wages"),
      ss_tax: z.number().describe("Box 4: SS tax withheld"),
      medicare_wages: z.number().describe("Box 5: Medicare wages"),
      medicare_tax: z.number().describe("Box 6: Medicare tax withheld"),
      state_wages: z.number().optional(),
      state_withheld: z.number().optional(),
      code_12: z.array(z.object({ code: z.string(), amount: z.number() })).optional().describe("Box 12 entries (e.g. [{code:'W',amount:470.58}])"),
      owner: z.enum(["taxpayer", "spouse"]).default("taxpayer").describe("Whose W-2 this is"),
      box_14a: z.array(z.object({ description: z.string(), amount: z.number() })).optional()
        .describe("Box 14 other entries, e.g. [{description:'414(h)',amount:3000}]"),
      box_14b: z.string().optional().describe("Box 14b: Treasury tipped occupation code"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.w2s.push({
        employer: params.employer,
        wages: params.wages,
        federalWithheld: params.federal_withheld,
        ssWages: params.ss_wages,
        ssTaxWithheld: params.ss_tax,
        medicareWages: params.medicare_wages,
        medicareTaxWithheld: params.medicare_tax,
        stateWages: params.state_wages || 0,
        stateWithheld: params.state_withheld || 0,
        code12: params.code_12 || [],
        box14a: params.box_14a || [],
        box14b: params.box_14b || "",
        owner: params.owner || "taxpayer",
        isStatutoryEmployee: false,
      });
      await saveReturn(params.return_id, data, null, "draft");

      const totalWages = data.w2s.reduce((s, w) => s + w.wages, 0);
      return { content: [{ type: "text", text: `W-2 added: ${params.employer} ($${params.wages.toFixed(2)}) for the ${params.owner || "taxpayer"}\nTotal W-2s: ${data.w2s.length}\nTotal wages: $${totalWages.toFixed(2)}` }] };
    }
  );

  // --- crow_tax_add_1099 ---
  server.tool(
    "crow_tax_add_1099",
    "Add a 1099 form (SA, INT, DIV, NEC, G, MISC).",
    {
      return_id: z.string(),
      type: z.enum(["SA", "INT", "DIV", "NEC", "G", "MISC"]).describe("1099 type"),
      payer: z.string(),
      // Fields vary by type — all optional, use what applies
      amount: z.number().optional().describe("Primary amount (interest, compensation, distribution, etc.)"),
      qualified_dividends: z.number().optional(),
      capital_gain_distributions: z.number().optional(),
      distribution_code: z.number().optional().describe("For 1099-SA: distribution code"),
      federal_withheld: z.number().optional(),
      unemployment: z.number().optional().describe("For 1099-G: unemployment compensation"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      const typeKey = params.type.toLowerCase();
      const formMap = { sa: "sa", int: "int", div: "div", nec: "nec", g: "g", misc: "misc" };
      const key = formMap[typeKey];

      let entry;
      switch (typeKey) {
        case "sa":
          entry = { payer: params.payer, grossDistribution: params.amount || 0, distributionCode: params.distribution_code || 1, hsaOrMsa: "hsa" };
          break;
        case "int":
          entry = { payer: params.payer, interest: params.amount || 0, federalWithheld: params.federal_withheld || 0 };
          break;
        case "div":
          entry = { payer: params.payer, ordinaryDividends: params.amount || 0, qualifiedDividends: params.qualified_dividends || 0, capitalGainDistributions: params.capital_gain_distributions || 0, federalWithheld: params.federal_withheld || 0 };
          break;
        case "nec":
          entry = { payer: params.payer, nonemployeeCompensation: params.amount || 0, federalWithheld: params.federal_withheld || 0 };
          break;
        case "g":
          entry = { payer: params.payer, unemploymentCompensation: params.unemployment || 0, stateRefund: params.amount || 0, federalWithheld: params.federal_withheld || 0 };
          break;
        case "misc":
          entry = { payer: params.payer, otherIncome: params.amount || 0, federalWithheld: params.federal_withheld || 0 };
          break;
      }

      if (!data.income1099) data.income1099 = { sa: [], int: [], div: [], nec: [], g: [], misc: [] };
      if (!data.income1099[key]) data.income1099[key] = [];
      data.income1099[key].push(entry);
      await saveReturn(params.return_id, data, null, "draft");

      return { content: [{ type: "text", text: `1099-${params.type} added from ${params.payer}.\nAmount: $${(params.amount || 0).toFixed(2)}` }] };
    }
  );

  // --- crow_tax_add_1098 ---
  server.tool(
    "crow_tax_add_1098",
    "Add a 1098 form (E for student loan, main for mortgage).",
    {
      return_id: z.string(),
      type: z.enum(["E", "main"]).describe("1098 type: E = student loan interest, main = mortgage"),
      amount: z.number().describe("Interest amount"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      if (!data.deductions) data.deductions = {};

      if (params.type === "E") {
        data.deductions.studentLoanInterest = (data.deductions.studentLoanInterest || 0) + params.amount;
      } else {
        data.deductions.mortgageInterest = (data.deductions.mortgageInterest || 0) + params.amount;
      }
      await saveReturn(params.return_id, data, null, "draft");

      return { content: [{ type: "text", text: `1098${params.type === "E" ? "-E" : ""} added: $${params.amount.toFixed(2)} ${params.type === "E" ? "student loan interest" : "mortgage interest"}` }] };
    }
  );

  // --- crow_tax_add_deduction ---
  server.tool(
    "crow_tax_add_deduction",
    "Add a deduction (educator expense, charitable, medical, SALT, etc.).",
    {
      return_id: z.string(),
      type: z.enum(["educator", "charitable", "medical", "salt", "ira", "other_itemized"]),
      amount: z.number(),
      // Educator-specific fields
      educator_name: z.string().optional(),
      educator_role: z.enum(["teacher", "instructor", "counselor", "principal", "aide"]).optional(),
      k12_school: z.boolean().optional(),
      hours_per_year: z.number().optional(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      if (!data.deductions) data.deductions = {};

      switch (params.type) {
        case "educator":
          if (!data.deductions.educatorExpenses) data.deductions.educatorExpenses = [];
          data.deductions.educatorExpenses.push({
            name: params.educator_name || "Unknown",
            role: params.educator_role || "teacher",
            k12School: params.k12_school !== false,
            hoursPerYear: params.hours_per_year || 1800,
            amount: params.amount,
          });
          break;
        case "charitable":
          data.deductions.charitableDonations = (data.deductions.charitableDonations || 0) + params.amount;
          break;
        case "medical":
          data.deductions.medicalExpenses = (data.deductions.medicalExpenses || 0) + params.amount;
          break;
        case "salt":
          data.deductions.saltTaxes = (data.deductions.saltTaxes || 0) + params.amount;
          break;
        case "ira":
          data.deductions.iraContributions = (data.deductions.iraContributions || 0) + params.amount;
          break;
        case "other_itemized":
          data.deductions.otherItemized = (data.deductions.otherItemized || 0) + params.amount;
          break;
      }
      await saveReturn(params.return_id, data, null, "draft");

      return { content: [{ type: "text", text: `Deduction added: ${params.type} — $${params.amount.toFixed(2)}` }] };
    }
  );

  // --- crow_tax_add_dependent ---
  server.tool(
    "crow_tax_add_dependent",
    "Add a dependent to the return.",
    {
      return_id: z.string(),
      name: z.string(),
      ssn: z.string(),
      date_of_birth: z.string(),
      relationship: z.string(),
      months_lived: z.number().optional(),
      qualifies_ctc: z.boolean().optional().describe("Qualifies for child tax credit"),
      qualifies_eitc: z.boolean().optional().describe("Qualifies for EITC"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.dependents.push({
        name: params.name,
        ssn: params.ssn,
        dateOfBirth: params.date_of_birth,
        relationship: params.relationship,
        monthsLived: params.months_lived,
        qualifiesForChildTaxCredit: params.qualifies_ctc || false,
        qualifiesForEitc: params.qualifies_eitc || false,
      });
      await saveReturn(params.return_id, data, null, "draft");

      return { content: [{ type: "text", text: `Dependent added: ${params.name} (${params.relationship})\nTotal dependents: ${data.dependents.length}` }] };
    }
  );

  // --- crow_tax_set_hsa ---
  server.tool(
    "crow_tax_set_hsa",
    "Set HSA details (coverage type, contributions, distributions).",
    {
      return_id: z.string(),
      coverage_type: z.enum(["self", "family"]),
      employer_contributions: z.number().describe("From W-2 code W (NOT deductible)"),
      personal_contributions: z.number().describe("Personal after-tax contributions (deductible)"),
      distributions: z.number().describe("From 1099-SA"),
      qualified_expenses: z.number().describe("Qualified medical expenses paid from HSA"),
      distribution_code: z.number().default(1),
      months_covered: z.number().min(1).max(12).default(12),
      catch_up_55: z.boolean().default(false),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.hsa = {
        coverageType: params.coverage_type,
        employerContributions: params.employer_contributions,
        personalContributions: params.personal_contributions,
        distributions: params.distributions,
        qualifiedExpenses: params.qualified_expenses,
        distributionCode: params.distribution_code,
        monthsCovered: params.months_covered,
        hadHdhpFullYear: params.months_covered === 12,
        catchUp55: params.catch_up_55,
      };
      await saveReturn(params.return_id, data, null, "draft");

      return { content: [{ type: "text", text: `HSA set: ${params.coverage_type} coverage\nEmployer (W-2 code W, NOT deductible): $${params.employer_contributions}\nPersonal (deductible): $${params.personal_contributions}\nDistributions: $${params.distributions}\nQualified expenses: $${params.qualified_expenses}` }] };
    }
  );

  // --- crow_tax_set_self_employment ---
  server.tool(
    "crow_tax_set_self_employment",
    "Add Schedule C self-employment income and expenses.",
    {
      return_id: z.string(),
      business_name: z.string().optional(),
      gross_receipts: z.number(),
      cost_of_goods_sold: z.number().default(0),
      expenses: z.object({
        advertising: z.number().default(0),
        carAndTruck: z.number().default(0),
        commissions: z.number().default(0),
        insurance: z.number().default(0),
        legalAndProfessional: z.number().default(0),
        officeExpense: z.number().default(0),
        rentOrLease: z.number().default(0),
        supplies: z.number().default(0),
        utilities: z.number().default(0),
        other: z.number().default(0),
      }).default({}),
      home_office_deduction: z.number().default(0),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.selfEmployment = {
        businessName: params.business_name,
        grossReceipts: params.gross_receipts,
        costOfGoodsSold: params.cost_of_goods_sold,
        expenses: params.expenses,
        homeOfficeDeduction: params.home_office_deduction,
      };
      await saveReturn(params.return_id, data, null, "draft");

      const totalExp = Object.values(params.expenses).reduce((s, v) => s + v, 0);
      const net = params.gross_receipts - params.cost_of_goods_sold - totalExp - params.home_office_deduction;
      return { content: [{ type: "text", text: `Schedule C set: ${params.business_name || "Self-employment"}\nGross receipts: $${params.gross_receipts}\nExpenses: $${totalExp}\nNet profit: $${net.toFixed(2)}` }] };
    }
  );

  // --- crow_tax_set_capital_gains ---
  server.tool(
    "crow_tax_set_capital_gains",
    "Replace ALL the capital gain/loss transactions typed in on this return with this list (the entries typed in " +
      "on the return are replaced; nothing imported is touched). To bring in a Coinbase file or a 1099 instead, use " +
      "crow_tax_import: imported transactions are kept in the household's ledger.",
    {
      return_id: z.string(),
      transactions: z.array(z.object({
        description: z.string(),
        date_acquired: z.string().optional(),
        date_sold: z.string(),
        proceeds: z.number(),
        cost_basis: z.number(),
        is_long_term: z.boolean(),
      })),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.capitalGains = params.transactions.map(t => ({
        description: t.description,
        dateAcquired: t.date_acquired,
        dateSold: t.date_sold,
        proceeds: t.proceeds,
        costBasis: t.cost_basis,
        isLongTerm: t.is_long_term,
      }));
      await saveReturn(params.return_id, data, null, "draft");

      const total = params.transactions.reduce((s, t) => s + (t.proceeds - t.cost_basis), 0);
      return { content: [{ type: "text", text: `Capital gains set: ${params.transactions.length} transaction(s)\nNet gain/loss: $${total.toFixed(2)}` }] };
    }
  );

  // --- crow_tax_set_capital_gains_source ---
  server.tool(
    "crow_tax_set_capital_gains_source",
    "Say which side a year's capital gains come from when both the household's imported transactions and the " +
      "entries typed in on the return carry some: the imported transactions (\"ledger\") or the entries typed in " +
      "on the return (\"manual\"). The saved result is cleared, so run crow_tax_calculate afterwards.",
    {
      return_id: z.string().describe("Tax return ID"),
      source: z.enum(["ledger", "manual"]).describe(
        "\"ledger\" for the household's imported transactions, \"manual\" for the entries typed in on the return"),
    },
    async (params) => {
      const keyring = await keyringFor(db);
      const answer = await setCapitalGainsSource(db, keyring, {
        returnId: params.return_id,
        source: params.source,
      });
      if (!answer.ok) return { isError: true, content: [{ type: "text", text: answer.message }] };
      const from = answer.source === "ledger"
        ? "the household's imported transactions"
        : "the entries typed in on this return";
      return {
        content: [{
          type: "text",
          text: `Capital gains for return ${params.return_id} come from ${from}.\n`
            + "Run crow_tax_calculate to work the return out again: the result stored before this choice no longer matches it.",
        }],
      };
    }
  );


  // --- the household ledger tools (T3c) ---
  // One rule for all four: the household is the named return's own, or is named outright, and a
  // return and a household that disagree are refused. Nothing here picks a household for the caller.
  const ledgerRefusal = (message) => ({ isError: true, content: [{ type: "text", text: message }] });
  const ledgerAnswer = (text) => ({ content: [{ type: "text", text }] });
  async function ledgerHousehold(params) {
    await server.ledgerReady;
    if (!ledgerIsReady) {
      return { problem: "The household ledger could not be started on this install, so nothing was done." };
    }
    const answer = await resolveHousehold(db, {
      returnId: params.return_id,
      householdId: params.household_id,
      // The household is inside the return's status seal: it is read through it (`import-flow.js`).
      keyring: await keyringFor(db),
    });
    return answer.ok ? { householdId: answer.householdId } : { problem: answer.message };
  }
  const householdShape = {
    return_id: z.string().optional().describe("A tax return ID: its household is used"),
    household_id: z.string().optional().describe("The household's name, when no return is given (a return and a household that disagree are refused)"),
  };

  // --- crow_tax_add_account ---
  server.tool(
    "crow_tax_add_account",
    "Add an investment account to a household's ledger: a regular account, an IRA, a Roth IRA or an employer plan, " +
      "owned by the taxpayer, the spouse or both. Accounts are what imports are filed under.",
    {
      ...householdShape,
      name: z.string().describe("What the person calls the account, such as \"Main exchange\""),
      account_type: z.enum(ACCOUNT_TYPES).describe("taxable, ira, roth_ira or employer_plan"),
      owner: z.enum(OWNERS).describe("taxpayer, spouse or joint"),
      custodian: z.string().optional().describe("The company that holds it"),
      closed: z.boolean().optional().describe("The account is closed"),
    },
    async (params) => {
      const where = await ledgerHousehold(params);
      if (where.problem) return ledgerRefusal(where.problem);
      const keyring = await keyringFor(db);
      const made = await addAccount(db, keyring, {
        householdId: where.householdId, name: params.name, accountType: params.account_type,
        owner: params.owner, custodian: params.custodian, closed: params.closed === true,
      });
      if (!made.ok) return ledgerRefusal(made.message);
      return ledgerAnswer(made.message);
    }
  );

  // --- crow_tax_import ---
  server.tool(
    "crow_tax_import",
    "Bring a Coinbase file or a 1099 into the household's ledger in two steps. First call with action \"preview\" " +
      "(the default): it reads the file and says what would be saved, WRITING NOTHING, and gives a preview number. " +
      "Show the person what it says, then call again with action \"confirm\" and that number to save it, or " +
      "\"cancel\" to throw it away. Rows held back as likely repeats are numbered: pass their numbers in " +
      "add_anyway or add_separate to add them after all. A Send or a Receive needs the person's answer (a move " +
      "between their own accounts, a purchase, a gift): pass it in classify. A purchase with no cost can be given " +
      "one in basis. A corrected 1099 is marked with corrected: true.",
    {
      ...householdShape,
      action: z.enum(["preview", "confirm", "cancel"]).default("preview"),
      account_id: z.string().optional().describe("The account the file belongs to, by name (add owner if two accounts share a name)"),
      owner: z.enum(OWNERS).optional().describe("Whose account it should be; refused when it is someone else's"),
      source: z.enum(["coinbase_history", "coinbase_fills", "1099_b", "1099_da", "1099_summary", "1099_statement"]).optional(),
      csv_text: z.string().optional().describe("The text of a Coinbase CSV, or of a pasted 1099 statement"),
      entry: z.object({}).passthrough().optional().describe("A typed 1099: { taxYear, payer, rows: [{ symbol, units, acquired, sold, proceeds, basis, term, ... }] } (for box totals: { form, taxYear, payer, boxes })"),
      corrected: z.boolean().optional().describe("This 1099 corrects an earlier entry"),
      import_id: z.string().optional().describe("The preview number, for confirm or cancel"),
      add_anyway: z.array(z.number()).optional().describe("Numbers of held rows to add anyway"),
      add_separate: z.array(z.number()).optional().describe("Numbers of rows to add as a separate sale"),
      corrections: z.array(z.number()).optional().describe("Numbers of held rows that correct an earlier entry"),
      moves: z.array(z.number()).optional().describe("Numbers of rows saved under another account that should move to this one"),
      classify: z.array(z.object({
        ref: z.number(),
        choice: z.enum(["self_transfer", "spend", "gift", "unknown_basis"]),
        other_account: z.string().optional().describe("For a move between own accounts: the other account's name"),
        worth: z.number().optional().describe("For a purchase or payment: what it was worth in dollars, when the file has no value"),
      })).optional(),
      basis: z.array(z.object({ ref: z.number(), cost: z.number() })).optional().describe("A cost for a purchase that has none"),
    },
    async (params) => {
      const where = await ledgerHousehold(params);
      if (where.problem) return ledgerRefusal(where.problem);
      const keyring = await keyringFor(db);
      const action = params.action ?? "preview";

      if (action === "cancel") {
        const done = await cancelImport(params.import_id, where.householdId);
        return done.ok ? ledgerAnswer(done.message) : ledgerRefusal(done.message);
      }
      if (action === "confirm") {
        const { choices, problem } = choicesFromRefs(params.import_id, {
          addAnyway: params.add_anyway, addSeparate: params.add_separate, corrections: params.corrections, moves: params.moves,
          classify: (params.classify ?? []).map((c) => ({ ref: c.ref, choice: c.choice, otherAccount: c.other_account, worth: c.worth })),
          basis: params.basis,
        });
        if (problem) return ledgerRefusal(problem);
        const done = await confirmImport(db, keyring, { importId: params.import_id, householdId: where.householdId, choices });
        return done.ok ? ledgerAnswer(done.message) : ledgerRefusal(done.message);
      }

      const preview = await previewImport(db, keyring, {
        householdId: where.householdId, accountId: params.account_id, source: params.source,
        text: params.csv_text, entry: params.entry, corrected: params.corrected === true, owner: params.owner,
      });
      if (!preview.ok) return ledgerRefusal(preview.message);
      return ledgerAnswer(`${describeReview(preview.review)}\n\nPreview number: ${preview.importId}`);
    }
  );

  // --- crow_tax_ledger_review ---
  server.tool(
    "crow_tax_ledger_review",
    "The one status view of a household's investments: its accounts, what is imported, which purchases still need " +
      "a cost, what is worth a second look, and which saved returns are out of date. Plain words, nothing changes.",
    { ...householdShape },
    async (params) => {
      const where = await ledgerHousehold(params);
      if (where.problem) return ledgerRefusal(where.problem);
      const status = await reviewLedger(db, await keyringFor(db), { householdId: where.householdId });
      return ledgerAnswer(describeStatus(status));
    }
  );

  // --- crow_tax_set_basis ---
  server.tool(
    "crow_tax_set_basis",
    "Give a purchase its cost (basis) by hand. The cost is kept as the person's own figure: importing the same " +
      "file again never changes it. Name the lot by its id, or by its asset and the day it was acquired.",
    {
      ...householdShape,
      lot_id: z.string().optional().describe("The lot's id"),
      asset: z.string().optional().describe("The asset, such as ETH, when no lot id is given"),
      acquired_on: z.string().optional().describe("The day it was acquired (YYYY-MM-DD), when no lot id is given"),
      cost: z.number().min(0).describe("What it cost, in dollars, fees included"),
      note: z.string().optional().describe("Where the figure came from"),
    },
    async (params) => {
      const where = await ledgerHousehold(params);
      if (where.problem) return ledgerRefusal(where.problem);
      const keyring = await keyringFor(db);
      let lotId = params.lot_id;
      if (!lotId) {
        if (!params.asset || !params.acquired_on) {
          return ledgerRefusal("Name the lot: give its id, or its asset and the day it was acquired. Nothing was changed.");
        }
        const lots = (await readLedger(db, keyring, { householdId: where.householdId })).lots.filter((lot) =>
          lot.needsBasis === true && String(lot.asset).toUpperCase() === params.asset.toUpperCase() && lot.acquiredAt === params.acquired_on);
        if (lots.length !== 1) {
          return ledgerRefusal(`${lots.length === 0 ? "No purchase needing a cost matches" : "More than one purchase matches"} that asset and day, so nothing was changed.`);
        }
        lotId = lots[0].id;
      }
      const done = await fixBasis(db, keyring, { householdId: where.householdId, lotId, cost: params.cost, note: params.note });
      return done.ok ? ledgerAnswer(done.message) : ledgerRefusal(done.message);
    }
  );

  // --- crow_tax_add_education_credit ---
  server.tool(
    "crow_tax_add_education_credit",
    "Add a 1098-T education credit (AOTC or Lifetime Learning Credit).",
    {
      return_id: z.string(),
      student_name: z.string(),
      institution: z.string(),
      tuition_paid: z.number().describe("1098-T Box 1: Qualified tuition and expenses"),
      scholarships: z.number().default(0).describe("1098-T Box 5: Scholarships or grants"),
      is_graduate: z.boolean().default(false).describe("1098-T Box 9: Graduate student"),
      is_half_time: z.boolean().default(true).describe("1098-T Box 8: At least half-time"),
      years_claimed_aotc: z.number().default(0).describe("Prior years AOTC claimed (max 4 total)"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      if (!data.educationCredits) data.educationCredits = [];

      // Check for existing credit for same student — update instead of duplicate
      const existingIdx = data.educationCredits.findIndex(c =>
        c.studentName?.toLowerCase() === params.student_name.toLowerCase() ||
        c.institution?.toLowerCase() === params.institution.toLowerCase()
      );
      if (existingIdx >= 0) {
        data.educationCredits.splice(existingIdx, 1);
      }

      data.educationCredits.push({
        studentName: params.student_name,
        institution: params.institution,
        tuitionPaid: params.tuition_paid,
        scholarships: params.scholarships,
        isGraduate: params.is_graduate,
        isHalfTime: params.is_half_time,
        yearsClaimedAotc: params.years_claimed_aotc,
        felonyDrugConviction: false,
      });
      await saveReturn(params.return_id, data, null, "draft");

      const qualified = Math.max(0, params.tuition_paid - params.scholarships);
      const creditType = params.is_graduate ? "Lifetime Learning Credit" : "American Opportunity Credit";
      return { content: [{ type: "text", text: `Education credit added: ${params.student_name} at ${params.institution}\nQualified expenses: $${qualified.toFixed(2)} ($${params.tuition_paid} tuition - $${params.scholarships} scholarships)\nCredit type: ${creditType}` }] };
    }
  );

  // --- crow_tax_set_special ---
  server.tool(
    "crow_tax_set_special",
    "Set special situations (6013(h) election, age, blindness). For age 65+: a date of birth, when present, decides; the flag is used only when no date of birth is saved.",
    {
      return_id: z.string(),
      nonresident_spouse_election: z.boolean().optional(),
      spouse_green_card_date: z.string().optional(),
      blind_taxpayer: z.boolean().optional(),
      blind_spouse: z.boolean().optional(),
      over_65_taxpayer: z.boolean().optional(),
      over_65_spouse: z.boolean().optional(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;
      data.specialSituations = {
        nonresidentSpouseElection: params.nonresident_spouse_election || false,
        spouseGreenCardDate: params.spouse_green_card_date,
        blindTaxpayer: params.blind_taxpayer || false,
        blindSpouse: params.blind_spouse || false,
        over65Taxpayer: params.over_65_taxpayer || false,
        over65Spouse: params.over_65_spouse || false,
      };
      await saveReturn(params.return_id, data, null, "draft");

      const flags = [];
      if (params.nonresident_spouse_election) flags.push("6013(h) election");
      if (params.over_65_taxpayer) flags.push("taxpayer 65+");
      if (params.over_65_spouse) flags.push("spouse 65+");
      return { content: [{ type: "text", text: `Special situations updated: ${flags.join(", ") || "none"}` }] };
    }
  );

  // --- crow_tax_set_schedule_1a ---
  // --- crow_tax_set_schedule_1a ---
  // One shape for the registered tool and for the handler's own check, so a
  // direct call gets the same refusals as a call through MCP.
  const schedule1AShape = {
    return_id: z.string().describe("Tax return ID"),
    tips_qualified_occupation: z.boolean().optional()
      .describe("Tips were earned in an occupation Treasury lists as customarily tipped"),
    tips: z.number().min(0).optional()
      .describe(`Qualified tips, entered by hand. ${TIPS_BOX12_NOTE}`),
    overtime_premium: z.number().min(0).optional()
      .describe("Overtime premium (the half above the regular rate)"),
    car_loan: z.object({
      interest: z.number().min(0).describe("Car-loan interest paid"),
      vin: Vin.optional().describe("VIN of the vehicle (exactly 17 characters when given)"),
      is_new: z.boolean().optional().describe("The vehicle is new"),
      us_final_assembly: z.boolean().optional().describe("The vehicle's final assembly was in the US"),
      purchased_after_2024: z.boolean().optional().describe("The debt was taken after 2024"),
      eligibility_confirmed: z.boolean().optional()
        .describe("The person confirmed first lien, personal use, a purchase (not a lease or refinance), " +
          "and a car, minivan, van, SUV, pickup or motorcycle under 14,000 lb"),
    }).optional(),
    taxpayer_date_of_birth: isoDate().optional().describe("Taxpayer date of birth (YYYY-MM-DD)"),
    spouse_date_of_birth: isoDate().optional().describe("Spouse date of birth (YYYY-MM-DD)"),
  };

  server.tool(
    "crow_tax_set_schedule_1a",
    "Set the Schedule 1-A items (qualified tips, overtime premium, car-loan interest) and the dates of birth " +
      "the senior deduction reads. Amounts are the same ones the taxpayer would enter on Schedule 1-A by hand. " +
      `For a 2026 return: ${TIPS_BOX12_NOTE}` +
      " The car-loan part needs the person's own confirmation of first lien, personal use, purchase (not lease " +
      "or refinance) and vehicle class/weight.",
    schedule1AShape,
    async (params) => {
      const parsed = z.object(schedule1AShape).safeParse(params);
      if (!parsed.success) {
        const text = parsed.error.issues
          .map(i => `${i.path.length > 0 ? i.path.join(".") : "input"}: ${i.message}`)
          .join("\n");
        return { isError: true, content: [{ type: "text", text }] };
      }

      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const data = ret.data;

      // Nothing is saved when a date of birth has no person to belong to.
      if (params.spouse_date_of_birth && !data.spouse) {
        return {
          isError: true,
          content: [{ type: "text", text: "This return has no spouse, so a spouse date of birth cannot be saved." }],
        };
      }

      if (!data.schedule1A) data.schedule1A = {};
      const s1a = data.schedule1A;
      if (params.tips_qualified_occupation !== undefined) s1a.tipsQualifiedOccupation = params.tips_qualified_occupation;
      if (params.tips !== undefined) s1a.tips = params.tips;
      if (params.overtime_premium !== undefined) s1a.overtimePremium = params.overtime_premium;
      if (params.car_loan) {
        s1a.carLoan = {
          interest: params.car_loan.interest,
          vin: params.car_loan.vin,
          isNew: params.car_loan.is_new === true,
          usFinalAssembly: params.car_loan.us_final_assembly === true,
          purchasedAfter2024: params.car_loan.purchased_after_2024 === true,
          eligibilityConfirmed: params.car_loan.eligibility_confirmed === true,
        };
      }
      if (params.taxpayer_date_of_birth) data.taxpayer.dateOfBirth = params.taxpayer_date_of_birth;
      if (params.spouse_date_of_birth) data.spouse.dateOfBirth = params.spouse_date_of_birth;
      await saveReturn(params.return_id, data, null, "draft");

      const lines = [
        "Schedule 1-A updated:",
        `  Qualified tips: ${s1a.tipsQualifiedOccupation ? "occupation flagged" : "occupation not flagged"}, $${(s1a.tips || 0).toFixed(2)}`,
        `  Overtime premium: $${(s1a.overtimePremium || 0).toFixed(2)}`,
        s1a.carLoan
          ? `  Car-loan interest: $${s1a.carLoan.interest.toFixed(2)}` +
            `${s1a.carLoan.vin ? ` (VIN ${s1a.carLoan.vin})` : " (no VIN given)"}`
          : "  Car-loan interest: none",
        s1a.carLoan
          ? "  Car-loan conditions (first lien, personal use, purchase, vehicle class/weight): " +
            `${s1a.carLoan.eligibilityConfirmed ? "confirmed" : "not confirmed, so nothing is allowed"}`
          : null,
        `  Taxpayer date of birth: ${data.taxpayer.dateOfBirth || "not set"}`,
        `  Spouse date of birth: ${data.spouse?.dateOfBirth || "not set"}`,
        "Run crow_tax_calculate to apply it.",
      ].filter(Boolean);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // --- crow_tax_calculate ---
  server.tool(
    "crow_tax_calculate",
    "Run the full tax calculation and return a summary with audit trail.",
    {
      return_id: z.string(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const book = await householdLedger(ret.householdId);
      if (book.error) {
        return { isError: true, content: [{ type: "text", text: book.error }] };
      }
      const { result, forms, warnings, errors } = processReturn(ret.data, { ledger: book.ledger });

      if (!result) {
        // A calculation that came back with nothing — a row the ledger cannot settle, the
        // choice between the two sides of the capital gains, a collectible — leaves no
        // result behind it: the one stored before it is cleared, so no form is ever made
        // from figures the ledger has moved past. A filed return is frozen; the plain
        // message about why the calculation failed stands either way.
        try {
          await saveReturn(params.return_id, ret.data, null, "draft");
        } catch {
          // A filed return is not written: nothing was saved, and the message is unchanged.
        }
        return { content: [{ type: "text", text: `Calculation failed:\n${errors.join("\n")}` }], isError: true };
      }

      await saveReturn(params.return_id, ret.data, result, errors.length > 0 ? "draft" : "calculated");

      const lines = [
        `=== Tax Return Summary (${result.taxYear} ${result.filingStatus.toUpperCase()}) ===`,
        ``,
        `Income:`,
        `  Wages:              $${result.income.totalWages.toFixed(2)}`,
        `  Interest:           $${result.income.taxableInterest.toFixed(2)}`,
        `  Dividends:          $${result.income.ordinaryDividends.toFixed(2)}`,
        `  Capital gains:      $${result.income.netCapitalGain.toFixed(2)}`,
        `  Other:              $${result.income.otherIncomeSchedule1.toFixed(2)}`,
        `  Total income:       $${result.income.totalIncome.toFixed(2)}`,
        ``,
        `Adjustments:          $${result.adjustments.totalAdjustments.toFixed(2)}`,
        `AGI:                  $${result.agi.toFixed(2)}`,
        `Deduction:            $${result.deduction.chosen.toFixed(2)} (${result.deduction.usesItemized ? "itemized" : "standard"})`,
        `Taxable income:       $${result.taxableIncome.toFixed(2)}`,
        ``,
        `Tax:                  $${result.tax.bracketTax.toFixed(2)}`,
        result.tax.seTax > 0 ? `  SE tax:             $${result.tax.seTax.toFixed(2)}` : null,
        `Credits:              $${result.credits.totalCredits.toFixed(2)}`,
        `Total tax:            $${result.result.totalTax.toFixed(2)}`,
        ``,
        `Payments:             $${result.payments.totalPayments.toFixed(2)}`,
        result.result.refundOrOwed >= 0
          ? `REFUND:               $${result.result.refundOrOwed.toFixed(2)}`
          : `AMOUNT OWED:          $${Math.abs(result.result.refundOrOwed).toFixed(2)}`,
        ``,
        `Required forms: ${Object.keys(forms).join(", ")}`,
      ].filter(Boolean);

      if (warnings.length > 0) {
        lines.push(``, `Warnings:`, ...warnings.map(w => `  - ${w}`));
      }
      if (errors.length > 0) {
        lines.push(``, `Errors:`, ...errors.map(e => `  - ${e}`));
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // --- crow_tax_get_form ---
  server.tool(
    "crow_tax_get_form",
    "Get line-by-line values for a specific form.",
    {
      return_id: z.string(),
      form: z.string().describe("Form ID: f1040, schedule1, scheduleC, scheduleD, scheduleSE, f8889, f8812"),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
      if (!ret.result) return { content: [{ type: "text", text: "Return not yet calculated. Run crow_tax_calculate first." }], isError: true };

      const lines = getFormLines(params.form, ret.result, ret.data);
      if (lines.error) return { content: [{ type: "text", text: lines.error }], isError: true };

      const formInfo = FORM_REGISTRY[params.form];
      const formatted = Object.entries(lines)
        .filter(([key, v]) => !key.startsWith("_") && v !== 0 && v !== "" && v != null)
        .map(([k, v]) => `  Line ${k}: ${typeof v === "number" ? `$${v.toFixed(2)}` : v}`)
        .join("\n");

      // A form with no fillable PDF map is copied onto the official form by hand.
      const byHand = formInfo?.fillByHand
        ? `\n\nFill by hand: ${formInfo.fillByHandNote || "no fillable PDF map yet"}`
        : "";
      // A result the ledger has moved past says so here, where its figures are read.
      const note = recalculateNote(ret);

      return { content: [{ type: "text", text: `${params.form} — Line Values:\n\n${formatted || "(all lines are $0)"}${byHand}${note ? `\n\n${note}` : ""}` }] };
    }
  );

  // --- crow_tax_validate ---
  server.tool(
    "crow_tax_validate",
    "Check the return for errors and warnings.",
    {
      return_id: z.string(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };

      const book = await householdLedger(ret.householdId);
      if (book.error) {
        return { isError: true, content: [{ type: "text", text: book.error }] };
      }
      const { result, warnings, errors } = processReturn(ret.data, { ledger: book.ledger });
      const lines = [];

      if (errors.length > 0) {
        lines.push(`Errors (${errors.length}):`, ...errors.map(e => `  - ${e}`));
      } else {
        lines.push("No errors found.");
      }

      if (warnings.length > 0) {
        lines.push(``, `Warnings (${warnings.length}):`, ...warnings.map(w => `  - ${w}`));
      }

      if (result) {
        lines.push(``, `Audit trail (${result.workPapers.length} entries):`);
        for (const wp of result.workPapers.slice(0, 10)) {
          lines.push(`  ${wp.line}: $${typeof wp.value === "number" ? wp.value.toFixed(2) : wp.value} — ${wp.explanation}`);
        }
        if (result.workPapers.length > 10) {
          lines.push(`  ... and ${result.workPapers.length - 10} more`);
        }
      }

      // The same word the form figures carry: a result stored before the ledger kept
      // digests is neither fresh nor out of date on its own.
      const note = recalculateNote(ret);
      if (note) lines.push(``, note);

      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // --- crow_tax_generate_pdfs ---
  server.tool(
    "crow_tax_generate_pdfs",
    "Fill IRS PDF forms and generate a summary document. The forms are stored encrypted; download them from the Tax Filing panel (Returns tab).",
    {
      return_id: z.string(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
      // Writing the forms is writing the return's own figures to disk: a filed return is
      // left exactly as it was sent. `loadReturn` reads the status through the row's own seal,
      // so `ret.status` is that seal's answer and never the bare column.
      if (ret.status === "filed") {
        return { isError: true, content: [{ type: "text", text: FILED_MESSAGE }] };
      }
      // The forms are made from the saved result, so a result the ledger has moved past (or
      // no result at all) is refused rather than copied onto a form.
      if (!ret.result || ret.recalculateNeeded !== false) {
        return { isError: true, content: [{ type: "text", text: STALE_RESULT_MESSAGE }] };
      }

      try {
        const { fillForms } = await import("../pdf/fill-forms.js");
        const { generateSummary } = await import("../pdf/generate-summary.js");
        const dir = taxOutputDir();
        const key = getEncryptionKey();
        // The bytes go straight into the encrypted store; plain data is never written.
        const write = async (name, bytes) => {
          await writeEncryptedOutput({ dir, returnId: params.return_id, name, bytes, key });
          return name;
        };

        const filled = await fillForms(ret.result, ret.data, dir, { write });
        const summary = await generateSummary(ret.result, ret.data, dir, { write });
        const names = [...filled, summary].filter(Boolean).map(String);

        // Forms with no fillable PDF map are listed as "fill by hand" rather than
        // as a PDF path that does not exist.
        const byHand = Object.entries(getAllFormLines(ret.result, ret.data))
          .filter(([formId]) => FORM_REGISTRY[formId]?.fillByHand)
          .map(([formId, formData]) =>
            `  - ${formData.name}: fill by hand — ${FORM_REGISTRY[formId].fillByHandNote}`);

        const lines = [
          "PDFs generated (stored encrypted):",
          ...names.map(n => `  - ${n}`),
          "",
          "Download them from the Tax Filing panel (Returns tab), under 'Download my forms'.",
        ];
        if (byHand.length > 0) {
          lines.push("", "Fill by hand (no fillable PDF map yet):", ...byHand);
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `PDF generation failed: ${err.message}\n\nMake sure IRS PDF templates are in pdf/templates/. Run pdf/discover-fields.js to inspect field names.` }], isError: true };
      }
    }
  );

  // --- crow_tax_filing_guide ---
  server.tool(
    "crow_tax_filing_guide",
    "Generate step-by-step filing instructions for IRS Free File Fillable Forms.",
    {
      return_id: z.string(),
    },
    async (params) => {
      const ret = await loadReturn(params.return_id);
      if (!ret) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
      // The guide is built from the saved result: a result the ledger has moved past is
      // refused in the same words the forms are, rather than read out as if it were current.
      if (!ret.result || ret.recalculateNeeded !== false) {
        return { isError: true, content: [{ type: "text", text: STALE_RESULT_MESSAGE }] };
      }

      const result = ret.result;
      const needed = requiredForms(result, ret.data);

      const guide = [
        "=== Filing Guide: IRS Free File Fillable Forms ===",
        "",
        "Go to: https://www.freefilefillableforms.com",
        "",
        "IMPORTANT: Fill forms in dependency order (bottom-up):",
        "  Supporting forms FIRST, then Form 1040 LAST.",
        "",
        "Form fill order:",
      ];

      // Dependency order: supporting forms first, 1040 last
      const order = needed.filter(f => f !== "f1040").concat(["f1040"]);
      order.forEach((formId, i) => {
        const byHand = FORM_REGISTRY[formId]?.fillByHand ? " (fill by hand)" : "";
        guide.push(`  ${i + 1}. ${formId}${byHand}`);
      });

      const byHandForms = needed.filter(f => FORM_REGISTRY[f]?.fillByHand);
      if (byHandForms.length > 0) {
        guide.push(
          "",
          "Fill by hand (no fillable PDF map yet):",
          ...byHandForms.map(f => `  - ${FORM_REGISTRY[f].name}: ${FORM_REGISTRY[f].fillByHandNote}`),
        );
      }

      guide.push(
        "",
        "For each form:",
        "  1. Select the form from the left panel",
        "  2. Enter values from crow_tax_get_form output",
        "  3. Click 'Do the Math' button (CRITICAL — validates calculations)",
        "  4. Review for any error messages",
        "",
        "After all forms are filled:",
        "  1. Review the complete return",
        "  2. Sign electronically",
        "  3. Submit",
        "",
        `Expected result: ${result.result.refundOrOwed >= 0 ? `REFUND of $${result.result.refundOrOwed.toFixed(2)}` : `OWE $${Math.abs(result.result.refundOrOwed).toFixed(2)}`}`,
      );

      if (ret.data.specialSituations?.nonresidentSpouseElection) {
        guide.push(
          "",
          "SPECIAL: Section 6013(h) Election",
          "  Attach a signed statement choosing to be treated as resident.",
          "  FFFF does not support attachments — you may need to mail this.",
        );
      }

      return { content: [{ type: "text", text: guide.join("\n") }] };
    }
  );

  // --- crow_tax_ingest_document ---
  server.tool(
    "crow_tax_ingest_document",
    "Read a tax document PDF (W-2, 1099, 1098-T) and extract data. Returns extracted values with confidence scores. Low-confidence fields MUST be confirmed with the user before adding to the return.",
    {
      file_path: z.string().describe("Absolute path to the PDF file"),
      document_type: z.enum(["w2", "1099-sa", "1099-int", "1099-div", "1099-nec", "1099-g", "1099-misc", "1098-t"])
        .describe("Type of tax document"),
      return_id: z.string().optional().describe("If provided, auto-add to this return after user confirms"),
    },
    async (params) => {
      try {
        const { ingestDocument } = await import("../engine/ingest/index.js");
        const result = await ingestDocument(params.file_path, params.document_type);

        const lines = [
          `=== Document Ingested: ${params.document_type.toUpperCase()} ===`,
          `File: ${params.file_path}`,
          `Method: ${result.method}`,
          ``,
          `Extracted Data:`,
          ...Object.entries(result.data)
            .filter(([_, v]) => v !== "" && v !== 0 && v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0))
            .map(([k, v]) => {
              const conf = result.confidence[k];
              const confStr = conf ? ` (confidence: ${Math.round(conf * 100)}%)` : "";
              const val = typeof v === "number" ? `$${v.toFixed(2)}` : JSON.stringify(v);
              return `  ${k}: ${val}${confStr}`;
            }),
        ];

        if (result.low_confidence_fields.length > 0) {
          lines.push(
            ``,
            `LOW CONFIDENCE — Please verify these fields with the user:`,
            ...result.low_confidence_fields.map(f => `  ${f.field}: ${f.score}% confidence`),
          );
        }

        if (result.warnings.length > 0) {
          lines.push(``, `Warnings:`, ...result.warnings.map(w => `  - ${w}`));
        }

        if (params.return_id) {
          lines.push(
            ``,
            `Return ID: ${params.return_id}`,
            `To add this data, confirm the values above then use the appropriate crow_tax_add_* tool.`,
            `DO NOT auto-add without user confirmation of low-confidence fields.`,
          );
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (err) {
        return { content: [{ type: "text", text: `Ingestion failed: ${err.message}` }], isError: true };
      }
    }
  );

  // --- crow_tax_filing_packet ---
  server.tool(
    "crow_tax_filing_packet",
    "Make the filing packet for a return: the Free File Fillable Forms entry guide for Form 8949, the Form 8949 CSV, the worksheets with their audit trail, the pre-season checklist and (when there are rows) the Exception 2 statement. Rows that cannot be filed yet and things to check before filing are listed in the packet. Files are stored encrypted; download them from the Tax Filing panel (Returns tab).",
    {
      return_id: z.string().describe("Tax return ID"),
    },
    async (params) => {
      await server.ledgerReady;
      // The status and the household both come from the row's own seal, so the packet is never
      // made for a return whose status or household was changed by hand.
      const verified = await readVerifiedReturn(db, await keyringFor(db), params.return_id);
      if (!verified) return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
      if (verified.status === "filed") {
        return { isError: true, content: [{ type: "text", text: FILED_MESSAGE }] };
      }
      try {
        const made = await makeFilingPacket(db, await keyringFor(db), {
          returnId: params.return_id, dir: taxOutputDir(), key: getEncryptionKey(),
        });
        if (!made.ok) return { isError: true, content: [{ type: "text", text: made.message }] };
        return { content: [{ type: "text", text: packetSummaryText(made) }] };
      } catch (err) {
        // A record that cannot be read is answered in its own plain words, never as a guess.
        if (isAtRestError(err)) return { isError: true, content: [{ type: "text", text: err.message }] };
        console.warn(`[tax] filing packet failed (${err?.name ?? "Error"})`);
        return { isError: true, content: [{ type: "text", text: "The filing packet could not be made, and nothing was stored. Please try again." }] };
      }
    }
  );

  // --- crow_tax_mark_filed ---
  server.tool(
    "crow_tax_mark_filed",
    "Mark a return filed: the moment is recorded and nothing about the return can be changed afterwards. Only do this when the person says the return has been sent.",
    {
      return_id: z.string().describe("Tax return ID"),
      extension_filed: z.boolean().optional().describe("An extension was filed for this return"),
    },
    async (params) => {
      const answer = await markFiled(db, {
        returnId: params.return_id,
        extensionFiled: params.extension_filed === true,
        keyring: await keyringFor(db),
      });
      if (!answer.ok) return { isError: true, content: [{ type: "text", text: answer.message }] };
      return {
        content: [{
          type: "text",
          text: `Return ${params.return_id} is marked filed (${answer.filedAt}).\n`
            + "Nothing about it will be changed, saved or regenerated until it is reopened.",
        }],
      };
    }
  );

  // --- crow_tax_undo_mark_filed ---
  server.tool(
    "crow_tax_undo_mark_filed",
    "Reopen a return that was marked filed. This reopens a return the person already sent, so it needs confirm: true.",
    {
      return_id: z.string().describe("Tax return ID"),
      confirm: z.boolean().describe("Set to true to confirm reopening a filed return"),
    },
    async (params) => {
      const answer = await undoMarkFiled(db, {
        returnId: params.return_id,
        confirm: params.confirm === true,
        keyring: await keyringFor(db),
      });
      if (!answer.ok) return { isError: true, content: [{ type: "text", text: answer.message }] };
      return {
        content: [{
          type: "text",
          text: `Return ${params.return_id} is open again (status: ${answer.status}).`,
        }],
      };
    }
  );

  // --- crow_tax_list_backups ---
  server.tool(
    "crow_tax_list_backups",
    "List the safety backups taken before the ledger was set up: where each file is, when it was made and how big it is. Listing changes nothing.",
    {},
    async () => {
      const keyring = await keyringFor(db);
      const backups = await listBackups(db, keyring);
      if (backups.length === 0) {
        return { content: [{ type: "text", text: "There are no safety backups of the tax database." }] };
      }
      const lines = [
        `Safety backups of the tax database (${backups.length}), newest first:`,
        ...backups.map((entry) => `  - ${entry.name} — made ${entry.madeAt}, ${sizeText(entry.sizeBytes)}`),
        "",
        "Nothing is deleted on its own: crow_tax_delete_backup deletes one file, after confirm: true.",
      ];
      const rotation = rotationNotice(backups);
      if (rotation.show) lines.push("", rotation.message);
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }
  );

  // --- crow_tax_delete_backup ---
  server.tool(
    "crow_tax_delete_backup",
    "Delete one safety backup of the tax database by its exact name. Needs confirm: true. Nothing else in the folder is ever touched.",
    {
      name: z.string().describe("The backup file's name, as crow_tax_list_backups gives it"),
      confirm: z.boolean().describe("Set to true to confirm deleting that file"),
    },
    async (params) => {
      const answer = await deleteBackup(db, { name: params.name, confirm: params.confirm === true });
      if (!answer.ok) return { isError: true, content: [{ type: "text", text: answer.message }] };
      return { content: [{ type: "text", text: answer.message }] };
    }
  );

  // --- crow_tax_purge_return ---
  server.tool(
    "crow_tax_purge_return",
    "Delete tax return data after filing. This is irreversible.",
    {
      return_id: z.string(),
      confirm: z.boolean().describe("Set to true to confirm deletion"),
    },
    async (params) => {
      // Whether this return was filed decides what the person is told before they confirm:
      // a filed return's own records are worth keeping. Read through its own seal, before the
      // prompt, so the answer is about this return and nothing else. A database whose key is
      // not in hand cannot be asked: the note is then left out, and nothing is decided by it.
      let keyring = null;
      try { keyring = await keyringFor(db); } catch { keyring = null; }
      let filedReturn = false;
      try {
        const found = await readVerifiedReturn(db, keyring, params.return_id);
        filedReturn = found?.status === "filed";
      } catch {
        // A status that does not match its record is reported as filed, never as open.
        filedReturn = true;
      }

      if (!params.confirm) {
        const keep = filedReturn
          ? " This return is marked filed, and the IRS expects tax records to be kept for at least 3 years."
          : "";
        return {
          content: [{
            type: "text",
            text: `This will permanently delete all data for return ${params.return_id}.${keep} Call again with confirm: true to proceed.`,
          }],
        };
      }

      // Purge does not need to read the return's figures: a record with no readable key must
      // still go. What it does need is the household its purged status is sealed under, and
      // that comes from the row's own record — a status or household changed by hand is
      // refused here rather than purged under a household nothing checked.
      let existing;
      let household = DEFAULT_HOUSEHOLD;
      if (keyring) {
        const verified = await readVerifiedReturn(db, keyring, params.return_id);
        if (!verified) {
          return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
        }
        existing = verified.row;
        household = verified.householdId;
      } else {
        existing = await readStatusRow(db, params.return_id);
        if (!existing) {
          return { content: [{ type: "text", text: `Return ${params.return_id} not found.` }], isError: true };
        }
      }

      // The return and the ledger rows the migration copied out of it go in one
      // transaction, so a purge never leaves half of it behind. The ledger's tables are
      // only there on a database whose migration ran. The zero fill is written with
      // secure_delete on, so the pages it overwrites are wiped rather than left in the file.
      //
      // The purged pair is written under a compare-and-swap on the version this purge read, and
      // the rows that follow it are written only beside that same pair: a return another save
      // changed in the meantime is refused instead of being wiped off the wrong row.
      const zeros = "0".repeat(1000);
      const previousVersion = returnStatusVersionOf(existing);
      const version = keyring ? nextReturnStatusVersion(keyring, params.return_id, previousVersion) : previousVersion;
      const purgedPair = "EXISTS (SELECT 1 FROM tax_returns WHERE id = ? AND status = 'purged' AND status_v = ?)";
      const statements = [{
        sql: "UPDATE tax_returns SET data = ?, result = ?, status = 'purged', status_mac = ?, status_v = ?, updated_at = datetime('now') WHERE id = ? AND status_v = ?",
        args: [zeros, zeros, keyring ? returnStatusMac(keyring, params.return_id, "purged", household, version) : null, version, params.return_id, previousVersion],
      }];
      if (await tableExists(db, "tax_dispositions")) {
        statements.push({
          sql: `DELETE FROM tax_dispositions WHERE source = ? AND ${purgedPair}`,
          args: [`legacy-return:${params.return_id}`, params.return_id, version],
        });
      }
      statements.push({ sql: `DELETE FROM tax_returns WHERE id = ? AND status = 'purged' AND status_v = ?`, args: [params.return_id, version] });
      const purged = await withSecureDelete(db, () => db.batch(statements));
      requireStatusWrite(purged?.[0]);
      if (keyring) recordReturnStatusVersion(keyring, params.return_id, version);
      // The generated forms go with the return.
      await deleteOutputs(taxOutputDir(), params.return_id);

      return { content: [{ type: "text", text: `Return ${params.return_id} deleted from the live database, and its generated forms removed. Safety backups made earlier (crow_tax_list_backups) hold the tax tables as they were and keep a copy until you delete them with crow_tax_delete_backup.` }] };
    }
  );

  // --- Prompt ---
  server.prompt(
    "tax-guide",
    "Tax filing workflow guide",
    async () => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Crow Tax Filing Guide

1. Create return — crow_tax_new_return (year, filing status, names, SSNs)
2. Add W-2s — crow_tax_add_w2 (one per employer)
3. Add 1099s — crow_tax_add_1099 (SA for HSA, INT, DIV, NEC, G, MISC)
4. Add 1098s — crow_tax_add_1098 (E for student loans, main for mortgage)
5. Add deductions — crow_tax_add_deduction (educator, charitable, medical, SALT)
6. Add dependents — crow_tax_add_dependent (if applicable)
7. Set HSA — crow_tax_set_hsa (coverage type, contributions, distributions)
8. Set SE income — crow_tax_set_self_employment (if applicable)
9. Set capital gains — crow_tax_set_capital_gains (if applicable)
9b. Set the capital gains source — crow_tax_set_capital_gains_source (only when both the imported transactions and the return's own entries carry gains)
10. Set special — crow_tax_set_special (6013(h), age 65+, blind)
10b. Set Schedule 1-A — crow_tax_set_schedule_1a (tips, overtime premium, car-loan interest, dates of birth)
11. Validate — crow_tax_validate (check for errors)
12. Calculate — crow_tax_calculate (run full computation)
13. Get forms — crow_tax_get_form (line-by-line values per form)
14. Generate PDFs — crow_tax_generate_pdfs (fill IRS forms)
15. Filing guide — crow_tax_filing_guide (step-by-step FFFF instructions)
15b. Mark filed — crow_tax_mark_filed (freezes the return; crow_tax_undo_mark_filed reopens it)
15c. Backups — crow_tax_list_backups, then crow_tax_delete_backup name, confirm: true (only when you no longer need it)
16. Purge — crow_tax_purge_return (after filing, delete data)

CRITICAL RULES:
- HSA employer contributions (W-2 code W) are NOT deductible
- Educator expense requires K-12, 900+ hours
- Fill forms in dependency order (supporting forms first, 1040 last)
- Always click "Do the Math" in Fillable Forms`,
        },
      }],
    })
  );

  return server;
}
