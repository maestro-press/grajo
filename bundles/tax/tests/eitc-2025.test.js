/**
 * Crow Tax — Earned income credit, TY2025 table and the section 32 computation.
 *
 * Run: node --test tests/eitc-2025.test.js
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { loadTables } from "../engine/index.js";
import { mk, calc, makeDependent } from "./helpers/builders.js";

describe("EITC — 2025 table", () => {
  it("test_eitc_2025_pinned_values", () => {
    const eitc = loadTables(2025).eitc;
    assert.ok(eitc, "the 2025 table should carry an eitc key");

    assert.equal(eitc.maxChildren, 3);
    assert.equal(eitc.investmentIncomeLimit, 11950);

    assert.deepEqual(eitc.earnedIncomeAmount, { "0": 8490, "1": 12730, "2": 17880, "3": 17880 });
    assert.deepEqual(eitc.amounts, { "0": 649, "1": 4328, "2": 7152, "3": 8046 });

    // Statutory credit and phase-out percentages, one key per child count.
    assert.deepEqual(eitc.creditRate, { "0": 0.0765, "1": 0.34, "2": 0.4, "3": 0.45 });
    assert.deepEqual(eitc.phaseoutRate, { "0": 0.0765, "1": 0.1598, "2": 0.2106, "3": 0.2106 });

    assert.deepEqual(eitc.phaseoutStart.single, { "0": 10620, "1": 23350, "2": 23350, "3": 23350 });
    assert.deepEqual(eitc.phaseoutStart.mfj, { "0": 17730, "1": 30470, "2": 30470, "3": 30470 });

    assert.deepEqual(eitc.incomeLimit.single, { "0": 19104, "1": 50434, "2": 57310, "3": 61555 });
    assert.deepEqual(eitc.incomeLimit.mfj, { "0": 26214, "1": 57554, "2": 64430, "3": 68675 });
  });
});

describe("EITC — section 32 computation for 2025", () => {
  it("test_eitc_2025_single_one_child_phaseout", () => {
    // Single, wages 30,000, one EITC child. The 30,000-30,049 band has
    // midpoint 30,025, which is above the 12,730 earned income amount.
    // Plateau: 34% x 12,730 = 4,328.20, capped at the 4,328 maximum.
    // Phase-out: 15.98% x (30,025 - 23,350 = 6,675) = 1,066.665.
    // 4,328 - 1,066.665 = 3,261.335 -> 3,261.
    const result = calc(mk({
      year: 2025,
      fs: "single",
      wages: 30000,
      dependents: [makeDependent({ eitc: true })],
    }));
    assert.equal(result.credits.eitc, 3261);
  });

  it("test_eitc_2025_old_simplified_branch_gone", () => {
    // The credit is computed, not handed the maximum: 3,261 rather than 4,328.
    const result = calc(mk({
      year: 2025,
      fs: "single",
      wages: 30000,
      dependents: [makeDependent({ eitc: true })],
    }));
    assert.notEqual(result.credits.eitc, 4328);
  });

  it("test_eitc_2025_no_children_plateau_start", () => {
    // Single, wages 9,000, no EITC children. Band midpoint 9,025 is above the
    // 8,490 earned income amount, so the phase-in is capped by the maximum:
    // 7.65% x 8,490 = 649.485 -> 649. AGI 9,025 is below the 10,620 phase-out
    // start, so nothing is reduced. EITC 649.
    const result = calc(mk({ year: 2025, fs: "single", wages: 9000, dependents: [] }));
    assert.equal(result.credits.eitc, 649);
  });

  it("test_eitc_2025_mfj_two_children_phaseout", () => {
    // MFJ, wages 45,000, two EITC children. Band midpoint 45,025.
    // Plateau: 40% x 17,880 = 7,152, the maximum for two children.
    // Phase-out: 21.06% x (45,025 - 30,470 = 14,555) = 3,065.283.
    // 7,152 - 3,065.283 = 4,086.717 -> 4,087.
    const result = calc(mk({
      year: 2025,
      fs: "mfj",
      wages: 45000,
      dependents: [
        makeDependent({ name: "Alex Q. Sample", eitc: true }),
        makeDependent({ name: "Kim Q. Sample", eitc: true }),
      ],
    }));
    assert.equal(result.credits.eitc, 4087);
  });
});

describe("EITC — 2024 table and computation", () => {
  it("test_eitc_2024_pinned_values", () => {
    const tables = loadTables(2024);
    const eitc = tables.eitc;
    assert.ok(eitc, "the 2024 table should carry an eitc key");

    assert.equal(eitc.maxChildren, 3);
    assert.equal(eitc.investmentIncomeLimit, 11600);

    assert.deepEqual(eitc.earnedIncomeAmount, { "0": 8260, "1": 12390, "2": 17400, "3": 17400 });
    assert.deepEqual(eitc.amounts, { "0": 632, "1": 4213, "2": 6960, "3": 7830 });

    // Statutory credit and phase-out percentages, one key per child count.
    assert.deepEqual(eitc.creditRate, { "0": 0.0765, "1": 0.34, "2": 0.4, "3": 0.45 });
    assert.deepEqual(eitc.phaseoutRate, { "0": 0.0765, "1": 0.1598, "2": 0.2106, "3": 0.2106 });

    assert.deepEqual(eitc.phaseoutStart.single, { "0": 10330, "1": 22720, "2": 22720, "3": 22720 });
    assert.deepEqual(eitc.phaseoutStart.mfj, { "0": 17250, "1": 29640, "2": 29640, "3": 29640 });

    assert.deepEqual(eitc.incomeLimit.single, { "0": 18591, "1": 49084, "2": 55768, "3": 59899 });
    assert.deepEqual(eitc.incomeLimit.mfj, { "0": 25511, "1": 56004, "2": 62688, "3": 66819 });

    assert.equal(
      !(tables.notPinned ?? []).includes("eitc"),
      true,
      "eitc must not be listed in notPinned"
    );
  });

  it("test_eitc_2024_single_no_children_plateau_start", () => {
    // Single, wages 9,000, no EITC children. Band midpoint 9,025 is above the
    // 8,260 earned income amount:
    // 7.65% x 9,025 = 690.41, which exceeds the 632 maximum, so the credit is
    // 632 (equivalently 7.65% x 8,260 = 631.89 -> 632). AGI 9,000 is below the
    // 10,330 phase-out start, so nothing is reduced. EITC 632.
    const result = calc(mk({ year: 2024, fs: "single", wages: 9000, dependents: [] }));
    assert.equal(result.credits.eitc, 632);
  });

  it("test_eitc_2024_mfj_one_child_phaseout", () => {
    // MFJ, wages 40,000, one EITC child. Band midpoint 40,025.
    // Plateau: 34% x 12,390 = 4,212.6, capped at the 4,213 maximum.
    // Phase-out: 15.98% x (40,025 - 29,640 = 10,385) = 1,659.523.
    // 4,213 - 1,659.523 = 2,553.477 -> 2,553.
    const result = calc(mk({
      year: 2024,
      fs: "mfj",
      wages: 40000,
      dependents: [makeDependent({ eitc: true })],
    }));
    assert.equal(result.credits.eitc, 2553);
  });
});

describe("T1b review fixes — 2024 EITC", () => {
  it("test_t1bfix_4_2024_mfs_keeps_the_work_paper_skip", () => {
    // Married filing separately is not eligible, so the missing table is skipped.
    const result = calc(mk({ year: 2024, fs: "mfs", wages: 20000 }));
    assert.equal(result.credits.eitc, 0);
    assert.equal(result.income.totalWages, 20000);
  });

  it("test_t1bfix_4_2024_zero_earned_income_calculates", () => {
    // No earned income: interest alone leaves the EITC work-paper skip in place.
    const result = calc(mk({
      year: 2024,
      fs: "single",
      wages: 0,
      income1099: { int: [{ payer: "Sample Bank", interest: 5000 }] },
    }));
    assert.equal(result.credits.eitc, 0);
    assert.equal(result.agi, 5000);
  });
});