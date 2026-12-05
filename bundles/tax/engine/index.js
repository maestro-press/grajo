/**
 * Crow Tax Engine — Public API
 *
 * Standalone module with zero Crow dependencies.
 * Import this to calculate taxes, get form lines, and validate returns.
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { TaxReturn } from "./schema.js";
import { calculate } from "./calculator.js";
import { buildForm8949, ledgerHasRowsForYear } from "./forms/f8949.js";
import { getFormLines, getAllFormLines, requiredForms, detectUnsupportedSituations } from "./forms/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Load tax tables for a given year.
 */
export function loadTables(year) {
  const path = resolve(__dirname, "tables", `${year}.json`);
  try {
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    throw new Error(`Tax tables for year ${year} not found. Available: 2024, 2025, 2026`);
  }
}

/**
 * The words a year whose capital gains sit on both sides is refused in: nothing is worked
 * out from either side until the person says which one the year's figures are.
 */
const TWO_SOURCES_MESSAGE =
  "Your capital gains come from two places: imported transactions and entries you typed in. Choose one.";
const TWO_SOURCES_HOW =
  " Use crow_tax_set_capital_gains_source (or the Capital gains source choice on the Tax Filing panel) "
  + "to pick \"ledger\" or \"manual\".";

/** Every non-stale record of one kind, as a plain list. */
function liveRecords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((record) => record && typeof record === "object" && record.stale_source !== true);
}

const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The calendar year a real date belongs to, or null for anything that is not one. */
function calendarYearOf(value) {
  if (typeof value !== "string") return null;
  const match = DATE_SHAPE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return year;
}

/** Whether a recorded asset class says the holding is a collectible. */
function looksCollectible(value) {
  return typeof value === "string" && value.trim().toLowerCase().includes("collectible");
}

/** The key a lot and a sale share when they are the same holding in the same account. */
function holdingKey(accountId, asset) {
  const account = accountId === null || accountId === undefined ? "" : String(accountId);
  const name = asset === null || asset === undefined ? "" : String(asset);
  return `${account}\u0000${name}`;
}

/**
 * How many of the ledger's live dispositions dated in the year are collectibles: the
 * disposition says so itself, its own asset class says so, or a lot the units came out of
 * says so — the lots it names when it names any, else every live lot of the same asset in
 * the same account. A copy of an old form's own row is reference, not a live figure.
 */
function collectibleDispositions(ledger, year) {
  const askedYear = Number(year);
  const lots = liveRecords(ledger?.lots);
  const lotsById = new Map();
  for (const lot of lots) {
    if (lot.id === null || lot.id === undefined) continue;
    const id = String(lot.id);
    if (!lotsById.has(id)) lotsById.set(id, lot);
  }

  return liveRecords(ledger?.dispositions).filter((row) => {
    if (calendarYearOf(row.disposedAt) !== askedYear) return false;
    if (row.isCollectible === true) return true;
    if (looksCollectible(row.assetClass)) return true;
    const named = Array.isArray(row.matchedLots)
      ? row.matchedLots.filter((entry) => (
        entry && typeof entry === "object" && entry.lotId !== null && entry.lotId !== undefined
      ))
      : [];
    const drawn = named.length > 0
      ? named.map((entry) => lotsById.get(String(entry.lotId))).filter(Boolean)
      : lots.filter((lot) => holdingKey(lot.accountId, lot.asset) === holdingKey(row.accountId, row.asset));
    return drawn.some((lot) => lot.isCollectible === true || looksCollectible(lot.assetClass));
  }).length;
}

/**
 * Validate and calculate a complete tax return.
 *
 * `options.ledger`, when it is given, is the household's ledger in the shape the engine
 * reads (`{accounts, lots, dispositions, transfers, washLinks, incomeItems, carryovers}`).
 * A year the ledger has a taxable disposition dated into is worked out from the ledger's
 * own Form 8949 rows instead of the return's capital-gain entries, and the form travels
 * with the result. A ledger that cannot be put on the form gives no result at all — the
 * error names the row that has to be settled first. With no ledger, or a year its rows do
 * not reach, the calculation is the one it has always been.
 *
 * A year both sides carry capital gains in is the person's own to settle: with
 * `capitalGainsSource` unset the return is refused and asked to choose, with "ledger" the
 * household's rows are the year's figures, and with "manual" the return's own entries are
 * (the ledger is not read for Schedule D at all). A ledger year with no entries typed in on
 * the return needs no choice.
 *
 * @param {object} rawReturn - Unvalidated tax return data
 * @param {object} options - `{ ledger }`, the household's ledger when there is one
 * @returns {{ result: object, forms: object, warnings: string[], errors: string[] }}
 */
export function processReturn(rawReturn, options = {}) {
  // Validate schema
  const parsed = TaxReturn.safeParse(rawReturn);
  if (!parsed.success) {
    return {
      result: null,
      forms: null,
      warnings: [],
      errors: parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`),
    };
  }

  const taxReturn = parsed.data;
  const tables = loadTables(taxReturn.taxYear);

  // The household's ledger stands in for the return's own capital-gain entries for a year
  // it has taxable dispositions in; nothing of it is read for a year it has none in.
  const ledger = options?.ledger ?? null;
  const ledgerHasRows = Boolean(ledger) && ledgerHasRowsForYear(ledger, taxReturn.taxYear);
  const manualEntries = taxReturn.capitalGains.length;

  // Which side the year's figures are read from. Both sides carrying capital gains is a
  // question only the person can answer: nothing is worked out, and no figure is invented
  // from one side while the other is silent.
  let readLedger = false;
  if (ledgerHasRows) {
    if (taxReturn.capitalGainsSource === "manual") {
      readLedger = false;
    } else if (taxReturn.capitalGainsSource === "ledger") {
      readLedger = true;
    } else if (manualEntries === 0) {
      readLedger = true;
    } else {
      return {
        result: null,
        forms: null,
        warnings: [],
        errors: [`${TWO_SOURCES_MESSAGE}${TWO_SOURCES_HOW}`],
      };
    }
  }

  let ledgerCapitalGains = null;
  let form8949 = null;

  if (readLedger) {
    let build;
    try {
      build = buildForm8949(ledger, taxReturn.taxYear, { exception1: true });
    } catch (err) {
      // A row that cannot be settled gives no Schedule D figure at all: the error's own
      // words name the row and what it is missing, and nothing here is worked out.
      return {
        result: null,
        forms: null,
        warnings: [],
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }

    // The 28% rate needs the Schedule D Tax Worksheet, which the calculator does not work
    // out, so a collectible among the ledger's own rows stops the return here.
    const collectibles = collectibleDispositions(ledger, taxReturn.taxYear);
    if (collectibles > 0) {
      return {
        result: null,
        forms: null,
        warnings: [],
        errors: [
          `28%-rate (collectibles) gain not supported: ${collectibles} ledger disposition(s) dated in ` +
          `${taxReturn.taxYear} are flagged as collectibles, so this return cannot be calculated.`,
        ],
      };
    }

    ledgerCapitalGains = {
      shortTerm: build.shortTermNet,
      longTerm: build.longTermNet,
      // Form 8949's Exception 1 takes a covered row off the pages onto Schedule D line 1a
      // (short) or 8a (long); the builder's own lines are handed over unchanged, so an
      // Exception 1 long-term row stays on 8a and never moves to 8b.
      lines: build.scheduleDLines,
      ...(taxReturn.capitalGainsSource === "ledger" ? { source: "ledger" } : {}),
    };
    form8949 = {
      pages: build.pages,
      boxTotals: build.boxTotals,
      exception1: build.exception1,
      statement: build.statement,
      digitalAssetAnswer: build.digitalAssetAnswer,
    };
  }

  // Calculate
  const result = ledgerCapitalGains
    ? calculate(taxReturn, tables, { ledgerCapitalGains })
    : calculate(taxReturn, tables);
  // The form the ledger's rows were put on travels with the result, so the forms it is
  // needed for and the lines it is copied from are read from the same figures.
  if (form8949) result.form8949 = form8949;

  // Get all form lines
  const forms = getAllFormLines(result, taxReturn);

  // Detect unsupported situations
  const warnings = detectUnsupportedSituations(taxReturn, tables);

  // Run validation checks
  const errors = validate(result, taxReturn, tables);

  return { result, forms, warnings, errors };
}

/**
 * Validate a calculated return for common errors.
 */
export function validate(result, taxReturn, tables) {
  const errors = [];

  // SSN format
  if (taxReturn.taxpayer.ssn && !/^\d{9}$/.test(taxReturn.taxpayer.ssn)) {
    errors.push("Taxpayer SSN must be exactly 9 digits");
  }
  if (taxReturn.spouse?.ssn && !/^\d{9}$/.test(taxReturn.spouse.ssn)) {
    errors.push("Spouse SSN must be exactly 9 digits");
  }

  // Filing status consistency
  if ((taxReturn.filingStatus === "mfj" || taxReturn.filingStatus === "mfs") && !taxReturn.spouse) {
    errors.push(`Filing status ${taxReturn.filingStatus} requires spouse information`);
  }
  if (taxReturn.filingStatus === "hoh" && taxReturn.dependents.length === 0) {
    errors.push("Head of Household filing status generally requires a qualifying dependent");
  }

  // Income cross-check
  const w2Total = taxReturn.w2s.reduce((s, w) => s + w.wages, 0);
  if (Math.abs(w2Total - result.income.totalWages) > 0.01) {
    errors.push(`W-2 wage total mismatch: sum is $${w2Total}, calculated $${result.income.totalWages}`);
  }

  // HSA validation
  if (taxReturn.hsa) {
    const maxContrib = tables.hsaLimits[taxReturn.hsa.coverageType];
    const catchUp = taxReturn.hsa.catchUp55 ? tables.hsaLimits.catchUp55 : 0;
    const totalLimit = maxContrib + catchUp;
    const employerContrib = taxReturn.w2s.reduce((s, w) => {
      return s + (w.code12?.filter(c => c.code === "W").reduce((ss, c) => ss + c.amount, 0) || 0);
    }, 0);
    const totalContrib = employerContrib + taxReturn.hsa.personalContributions;

    if (totalContrib > totalLimit) {
      errors.push(`HSA total contributions ($${totalContrib}) exceed ${taxReturn.hsa.coverageType} limit ($${totalLimit}). Excess contributions may be subject to 6% excise tax.`);
    }

    // CRITICAL: ensure employer contributions are not double-deducted
    if (result.hsa && result.hsa.deduction > taxReturn.hsa.personalContributions) {
      errors.push("HSA DEDUCTION ERROR: Deduction exceeds personal contributions. Employer W-2 code W contributions must NOT be deducted.");
    }
  }

  // Educator expense eligibility
  for (const ed of taxReturn.deductions.educatorExpenses) {
    if (!ed.k12School) {
      errors.push(`Educator expense for ${ed.name}: not a K-12 school — does not qualify`);
    }
    if (ed.hoursPerYear < 900) {
      errors.push(`Educator expense for ${ed.name}: ${ed.hoursPerYear} hours (need 900+) — does not qualify`);
    }
  }

  // Bracket sanity check
  if (result.taxableIncome > 0 && result.tax.bracketTax === 0) {
    errors.push("Warning: taxable income > 0 but computed tax is $0 — review calculation");
  }

  // SE tax when SE income exists
  if ((result.income.schedCNetProfit > 0 || result.income.nec1099Total > 0) && result.tax.seTax === 0) {
    errors.push("Warning: self-employment income present but SE tax is $0 — review calculation");
  }

  // Child tax credit requires qualifying children
  if (result.credits.childTaxCredit > 0 && !taxReturn.dependents.some(d => d.qualifiesForChildTaxCredit)) {
    errors.push("Child tax credit claimed but no qualifying children flagged");
  }

  return errors;
}

// Re-export for direct use
export { TaxReturn } from "./schema.js";
export { calculate } from "./calculator.js";
export { getFormLines, getAllFormLines, requiredForms, FORM_REGISTRY } from "./forms/index.js";
