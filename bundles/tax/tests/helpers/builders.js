/**
 * Crow Tax — Shared return builders for the engine tests.
 *
 * Run: node --test tests/capital-gains.test.js
 *      node --test tests/niit-forms.test.js
 *      node --test tests/eitc-2025.test.js
 */

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

import { calculate, loadTables } from "../../engine/index.js";
import { TaxReturn } from "../../engine/schema.js";

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "../fixtures/2025-sample.json"), "utf-8")
);

export function round2(n) {
  return Math.round(n * 100) / 100;
}

export function makeW2(opts) {
  const wages = opts.wages;
  const medicareWages = opts.medicareWages ?? wages;
  return {
    employer: opts.employer ?? "Sample Employer",
    wages,
    federalWithheld: opts.federalWithheld ?? 0,
    ssWages: opts.ssWages ?? wages,
    ssTaxWithheld: opts.ssTaxWithheld ?? round2(wages * 0.062),
    medicareWages,
    medicareTaxWithheld: opts.medicareTaxWithheld ?? round2(medicareWages * 0.0145),
    code12: [],
    isStatutoryEmployee: false,
  };
}

// One W-2, no HSA, no educator expenses, no 1099 forms, no dependents.
// Every key in `overrides` (capitalGains, capitalLossCarryover, income1099,
// otherInvestmentIncome, scheduleBAnswers, foreignEarnedIncomeExclusion, …)
// replaces or adds the matching return field as-is.
export function mk({ year = 2025, fs = "single", wages = 0, w2s = null, ...overrides }) {
  const ret = {
    ...fixture,
    taxYear: year,
    filingStatus: fs,
    w2s: w2s ?? [makeW2({ wages })],
    income1099: {},
    deductions: {},
    hsa: undefined,
    dependents: [],
    educationCredits: [],
    specialSituations: {},
    ...overrides,
  };
  if (fs === "mfj" || fs === "mfs") ret.spouse = fixture.spouse;
  else delete ret.spouse;
  return ret;
}

export function calc(raw) {
  return calculate(TaxReturn.parse(raw), loadTables(raw.taxYear));
}

// One synthetic dependent. EITC and CTC qualification are set per test.
export function makeDependent({ name = "Robin Q. Sample", eitc = false, ctc = false } = {}) {
  return {
    name,
    ssn: "000000003",
    dateOfBirth: "2015-04-01",
    relationship: "child",
    monthsLived: 12,
    qualifiesForChildTaxCredit: ctc,
    qualifiesForEitc: eitc,
  };
}