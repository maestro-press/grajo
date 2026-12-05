/**
 * Crow Tax — Tax Calculation Engine
 *
 * Takes a validated TaxReturn + TaxTables and computes the complete
 * federal tax liability. Returns a TaxResult with line values and
 * workPapers audit trail.
 */

/**
 * Round to nearest cent, without ever returning negative zero.
 */
function round2(n) {
  const v = Math.round(n * 100) / 100;
  return v === 0 ? 0 : v;
}

/**
 * Enter a Schedule D line "in parentheses", without producing negative zero.
 */
function negate(n) {
  return n === 0 ? 0 : -n;
}

/**
 * A figure the household's ledger hands over: a number of dollars and cents already added
 * up, and 0 when nothing usable came with it.
 */
function cents(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return round2(value);
}

/**
 * Round down to nearest dollar (IRS convention for most lines).
 */
function roundDown(n) {
  return Math.floor(n);
}

/**
 * Calculate tax from progressive brackets.
 */
function calcBracketTax(taxableIncome, brackets) {
  let tax = 0;
  for (const bracket of brackets) {
    const max = bracket.max ?? Infinity;
    if (taxableIncome <= bracket.min) break;
    const taxable = Math.min(taxableIncome, max) - bracket.min;
    tax += taxable * bracket.rate;
  }
  return round2(tax);
}

// Taxable income at or above this amount is taxed by bracket instead of the Tax Table.
const TAX_TABLE_LIMIT = 100000;

/**
 * Middle of the Tax Table band that holds a taxable income under the limit.
 * Bands are 0-5, 5-15, 15-25, then 25-wide up to 3000, then 50-wide up to the limit.
 */
function taxTableMidpoint(taxableIncome) {
  if (taxableIncome < 5) return 2.5;
  if (taxableIncome < 15) return 10;
  if (taxableIncome < 25) return 20;
  if (taxableIncome < 3000) {
    const bandStart = 25 + Math.floor((taxableIncome - 25) / 25) * 25;
    return bandStart + 12.5;
  }
  const bandStart = 3000 + Math.floor((taxableIncome - 3000) / 50) * 50;
  return bandStart + 25;
}

/**
 * Tax from the Tax Table: band midpoint under the limit, exact brackets at or above it.
 */
function taxFromTable(taxableIncome, brackets) {
  if (taxableIncome >= TAX_TABLE_LIMIT) return calcBracketTax(taxableIncome, brackets);
  return Math.round(calcBracketTax(taxTableMidpoint(taxableIncome), brackets));
}

/**
 * Guard for a table value that a year may not carry yet.
 */
function needTable(tables, value, key) {
  if (value === undefined || value === null) {
    if (Array.isArray(tables.notPinned) && tables.notPinned.includes(key)) {
      throw new Error(`Tax table value "${key}" is not pinned for ${tables.year} (listed in notPinned)`);
    }
    throw new Error(`Tax table value "${key}" is not available for ${tables.year}`);
  }
  return value;
}

/**
 * Calculate phaseout reduction.
 * Returns the reduced amount after applying the phaseout.
 */
function applyPhaseout(amount, agi, start, end) {
  if (agi <= start) return amount;
  if (agi >= end) return 0;
  const ratio = (agi - start) / (end - start);
  return round2(amount * (1 - ratio));
}

/**
 * Get employer HSA contributions from W-2 code W entries.
 */
function getW2CodeWAmount(w2s) {
  let total = 0;
  for (const w2 of w2s) {
    if (w2.code12) {
      for (const entry of w2.code12) {
        if (entry.code === "W") total += entry.amount;
      }
    }
  }
  return round2(total);
}

/**
 * Sum one box 12 code across the W-2s.
 */
function getW2CodeSum(w2s, code) {
  let total = 0;
  for (const w2 of w2s) {
    for (const entry of w2.code12 || []) {
      if (entry.code === code) total += entry.amount;
    }
  }
  return round2(total);
}

/**
 * A stored date of birth (YYYY-MM-DD) as a UTC date, or null when it is not a
 * real calendar date. The parts go through Date.UTC, so the comparison below is
 * between dates and not between strings.
 */
function isoDateToUtc(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

/**
 * Whether a person is 65 by the end of the tax year. A saved date of birth, when
 * present, decides (65 means born before January 2 of taxYear - 64); the over-65
 * flag is used only when no date of birth is saved. `mismatch` says the two
 * disagreed, so the caller can say in the work papers which one was used.
 */
function isAge65(person, flag, taxYear) {
  const born = isoDateToUtc(person?.dateOfBirth);
  if (!born) return { is65: Boolean(flag), mismatch: false, dateOfBirth: null };
  const cutoff = new Date(Date.UTC(taxYear - 64, 0, 2));
  const is65 = born.getTime() < cutoff.getTime();
  return { is65, mismatch: Boolean(flag) !== is65, dateOfBirth: String(person.dateOfBirth) };
}

/**
 * Main calculation function.
 *
 * `opts.ledgerCapitalGains`, when it is given, is the household ledger's side of the year:
 * `{ shortTerm, longTerm, lines, source }` — the short-term and the long-term net its own
 * rows add up to, the Schedule D lines those rows were added up into, and an optional word
 * about where they came from. Those two nets stand in for the return's own capital-gain
 * entries, and the entries themselves are not read: their collectibles flag included.
 * `lines` is kept on the result, so the Schedule D map places the ledger's own lines.
 *
 * @param {object} taxReturn - Validated TaxReturn object
 * @param {object} tables - Tax tables for the filing year
 * @param {object} opts - Figures the household's ledger stands behind
 * @returns {object} TaxResult with all computed values and workPapers
 */
export function calculate(taxReturn, tables, opts = {}) {
  const wp = []; // workPapers audit trail
  const fs = taxReturn.filingStatus;
  // The ledger's own nets, when the caller hands them over: they take the place of the
  // return's capital-gain entries, so those entries are not read anywhere below.
  const ledgerCapitalGains = opts?.ledgerCapitalGains ?? null;

  // 1099-DIV boxes 2b/2c/2d feed the 25% and 28% rate lines of the Schedule D Tax
  // Worksheet, which this engine does not compute: refuse the return instead of
  // silently taxing those amounts at the wrong rate.
  const unsupportedDivBoxes = [
    { field: "unrecapturedSection1250Gain", box: "2b", label: "unrecaptured section 1250 gain" },
    { field: "section1202Gain", box: "2c", label: "section 1202 gain" },
    { field: "collectiblesGain", box: "2d", label: "collectibles (28% rate) gain" },
  ];
  for (const divBox of unsupportedDivBoxes) {
    const boxTotal = round2(
      (taxReturn.income1099?.div ?? []).reduce((sum, f) => sum + (f[divBox.field] || 0), 0)
    );
    if (boxTotal !== 0) {
      throw new Error(
        `Schedule D Tax Worksheet is not supported: 1099-DIV box ${divBox.box} (${divBox.label}) is non-zero ` +
        `($${boxTotal}). The 25%/28% rate lines are not computed, so this return cannot be calculated.`
      );
    }
  }

  // Form 2555 is not computed, and the exclusion changes the income lines, so
  // refuse a return that reports one instead of quietly ignoring the field.
  if ((taxReturn.foreignEarnedIncomeExclusion || 0) > 0) {
    throw new Error(
      `Form 2555 (foreign earned income exclusion) is not supported: this return reports an exclusion of ` +
      `$${taxReturn.foreignEarnedIncomeExclusion}, so it cannot be calculated.`
    );
  }

  // The 28% rate on collectibles needs the Schedule D Tax Worksheet, which this
  // engine does not compute. This reads the return's own entries, so it is skipped when
  // the ledger has taken their place: a collectible among the ledger's rows is refused
  // before the figures get here.
  if (!ledgerCapitalGains) {
    const collectibleTransactions = taxReturn.capitalGains.filter(t => t.isCollectible);
    if (collectibleTransactions.length > 0) {
      throw new Error(
        `28%-rate (collectibles) gain not supported: ${collectibleTransactions.length} ` +
        `transaction(s) are flagged as collectibles, so this return cannot be calculated.`
      );
    }
  }

  // --- INCOME ---

  // Wages (1040 line 1a)
  const totalWages = round2(taxReturn.w2s.reduce((sum, w) => sum + w.wages, 0));
  wp.push({
    line: "1040.1a",
    value: totalWages,
    explanation: taxReturn.w2s.length > 0
      ? `W-2 wages: ${taxReturn.w2s.map((w, i) => `#${i + 1} $${w.wages.toFixed(2)} (${w.employer})`).join(" + ")}`
      : "No W-2 income",
  });

  // Interest income (1040 line 2b): box 1 plus box 3 (US savings bond interest)
  const taxableInterest = round2(
    taxReturn.income1099.int.reduce(
      (sum, f) => sum + f.interest + (f.usSavingsBondInterest || 0),
      0
    )
  );
  wp.push({ line: "1040.2b", value: taxableInterest, explanation: "Taxable interest from 1099-INT forms" });

  // Tax-exempt interest (1040 line 2a)
  const taxExemptInterest = round2(
    taxReturn.income1099.int.reduce((sum, f) => sum + (f.taxExemptInterest || 0), 0)
  );

  // Ordinary dividends (1040 line 3a/3b)
  const ordinaryDividends = round2(
    taxReturn.income1099.div.reduce((sum, f) => sum + f.ordinaryDividends, 0)
  );
  const qualifiedDividends = round2(
    taxReturn.income1099.div.reduce((sum, f) => sum + (f.qualifiedDividends || 0), 0)
  );

  // Boxes 5 and 7 are part of their own forms (Form 8995, Form 1116), neither of
  // which this engine supports: record them as deliberately not claimed.
  const section199ADividends = round2(
    taxReturn.income1099.div.reduce((sum, f) => sum + (f.section199ADividends || 0), 0)
  );
  const foreignTaxPaid = round2(
    taxReturn.income1099.div.reduce((sum, f) => sum + (f.foreignTaxPaid || 0), 0)
  );
  const notClaimed = [];
  if (section199ADividends > 0) {
    notClaimed.push({
      item: "1099-DIV box 5",
      amount: section199ADividends,
      note: "Section 199A dividends are not claimed on this return (Form 8995 not supported)",
    });
    wp.push({
      line: "1099-DIV.5",
      value: section199ADividends,
      explanation: `1099-DIV box 5 section 199A dividends of $${section199ADividends} not claimed: the qualified business income deduction is not computed on this return (Form 8995 not supported)`,
    });
  }
  if (foreignTaxPaid > 0) {
    notClaimed.push({
      item: "1099-DIV box 7",
      amount: foreignTaxPaid,
      note: "Foreign tax paid is not claimed as a credit or deduction (Schedule 3/Form 1116 not supported)",
    });
    wp.push({
      line: "1099-DIV.7",
      value: foreignTaxPaid,
      explanation: `1099-DIV box 7 foreign tax paid of $${foreignTaxPaid} not claimed: a foreign tax credit or deduction is not computed on this return (Schedule 3/Form 1116 not supported)`,
    });
  }

  // Schedule D in full: lines 6-16 combine the year's transactions with any
  // carryover from the prior year, and line 21 limits a net loss.
  const capGainDist = round2(
    taxReturn.income1099.div.reduce((sum, f) => sum + (f.capitalGainDistributions || 0), 0)
  );
  // The year's two transaction nets. A ledger handed over has already added its own rows
  // up, and its figures are what the year came to; without one the return's own entries
  // are summed as they always were.
  const shortTermFromTxns = ledgerCapitalGains
    ? cents(ledgerCapitalGains.shortTerm)
    : round2(
      taxReturn.capitalGains
        .filter(t => !t.isLongTerm)
        .reduce((sum, t) => sum + (t.proceeds - t.costBasis), 0)
    );
  const longTermFromTxns = ledgerCapitalGains
    ? cents(ledgerCapitalGains.longTerm)
    : round2(
      taxReturn.capitalGains
        .filter(t => t.isLongTerm)
        .reduce((sum, t) => sum + (t.proceeds - t.costBasis), 0)
    );
  const carryInShortTerm = round2(taxReturn.capitalLossCarryover?.shortTerm || 0);
  const carryInLongTerm = round2(taxReturn.capitalLossCarryover?.longTerm || 0);

  const scheduleDLine6 = negate(carryInShortTerm);
  const scheduleDLine7 = round2(shortTermFromTxns - carryInShortTerm);
  const scheduleDLine13 = capGainDist;
  const scheduleDLine14 = negate(carryInLongTerm);
  const scheduleDLine15 = round2(longTermFromTxns + capGainDist - carryInLongTerm);
  const scheduleDLine16 = round2(scheduleDLine7 + scheduleDLine15);

  // Which way the Schedule D figures were read, in so many words. The rule: the ledger
  // replaces the return's own capital-gain entries only for a year its own live sales
  // date into, and where it does, the return's manual entries are set aside — and counted
  // here, so a reader can see how many were left out.
  const manualEntries = taxReturn.capitalGains.length;
  if (ledgerCapitalGains) {
    const entryWord = manualEntries === 1 ? "entry" : "entries";
    const verbWord = manualEntries === 1 ? "was" : "were";
    const sourceNote = typeof ledgerCapitalGains.source === "string" && ledgerCapitalGains.source.trim() !== ""
      ? ` Source: ${ledgerCapitalGains.source.trim()}.`
      : "";
    wp.push({
      line: "scheduleD.source",
      value: manualEntries,
      explanation:
        `Schedule D lines 1a, 1b, 2 and 3 (Part I) and 8a through 10 (Part II) are the household ledger's ` +
        `Form 8949 figures: the ledger has live dispositions dated in ${taxReturn.taxYear}, so its rows take ` +
        `the place of the return's own capital-gain entries. ${manualEntries} manual capital-gain ${entryWord} ` +
        `on the return ${verbWord} ignored.${sourceNote}`,
    });
  } else {
    wp.push({
      line: "scheduleD.source",
      value: manualEntries,
      explanation:
        `Schedule D lines 1a and 8a are the return's own capital-gain entries: no live disposition dated in ` +
        `${taxReturn.taxYear} comes from the household ledger, so there is nothing there to put in their place.`,
    });
  }

  wp.push({
    line: "scheduleD.6",
    value: scheduleDLine6,
    explanation: carryInShortTerm > 0
      ? `Schedule D line 6: short-term capital loss carryover of $${carryInShortTerm} from the prior year, entered in parentheses`
      : "Schedule D line 6: no short-term capital loss carryover from the prior year",
  });
  wp.push({
    line: "scheduleD.7",
    value: scheduleDLine7,
    explanation: `Schedule D line 7: short-term transactions $${shortTermFromTxns} - carryover $${carryInShortTerm} = $${scheduleDLine7}`,
  });
  wp.push({
    line: "scheduleD.13",
    value: scheduleDLine13,
    explanation: `Schedule D line 13: capital gain distributions from 1099-DIV box 2a = $${scheduleDLine13}`,
  });
  wp.push({
    line: "scheduleD.14",
    value: scheduleDLine14,
    explanation: carryInLongTerm > 0
      ? `Schedule D line 14: long-term capital loss carryover of $${carryInLongTerm} from the prior year, entered in parentheses`
      : "Schedule D line 14: no long-term capital loss carryover from the prior year",
  });
  wp.push({
    line: "scheduleD.15",
    value: scheduleDLine15,
    explanation: `Schedule D line 15: long-term transactions $${longTermFromTxns} + distributions $${capGainDist} - carryover $${carryInLongTerm} = $${scheduleDLine15}`,
  });
  wp.push({
    line: "scheduleD.16",
    value: scheduleDLine16,
    explanation: `Schedule D line 16: line 7 $${scheduleDLine7} + line 15 $${scheduleDLine15} = $${scheduleDLine16}${scheduleDLine16 < 0 ? " (a net capital loss)" : ""}`,
  });

  // Line 21 caps a net loss at the annual limit ($3,000, $1,500 married filing
  // separately) from the year's tables.
  const lossLimitTable = needTable(tables, tables.capitalLossLimit, "capitalLossLimit");
  const lossLimitKey = fs === "mfs" ? "mfs" : "default";
  const capitalLossLimit = needTable(
    tables,
    lossLimitTable[lossLimitKey],
    `capitalLossLimit.${lossLimitKey}`
  );
  let scheduleDLine21 = 0;
  let netCapitalGain;
  if (scheduleDLine16 < 0) {
    const allowedLoss = Math.min(-scheduleDLine16, capitalLossLimit);
    scheduleDLine21 = negate(allowedLoss);
    netCapitalGain = negate(allowedLoss);
    wp.push({
      line: "scheduleD.21",
      value: scheduleDLine21,
      explanation: -scheduleDLine16 <= capitalLossLimit
        ? `Schedule D line 21: the net loss of $${Math.abs(scheduleDLine16)} is within the annual limit of $${capitalLossLimit}, ` +
          `so all of it is deducted this year (1040 line 7) and nothing carries forward`
        : `Schedule D line 21: the net loss of $${Math.abs(scheduleDLine16)} is larger than the annual limit of $${capitalLossLimit}, ` +
          `so $${allowedLoss} is deducted this year (1040 line 7) and the rest carries forward`,
    });
  } else {
    netCapitalGain = scheduleDLine16;
    wp.push({
      line: "scheduleD.21",
      value: 0,
      explanation: "Schedule D line 21: line 16 is not a loss, so no loss is limited or carried forward",
    });
  }
  const netShortTermGain = scheduleDLine7;
  const netLongTermGain = scheduleDLine15;
  const scheduleD = {
    line6: scheduleDLine6,
    line7: scheduleDLine7,
    line13: scheduleDLine13,
    line14: scheduleDLine14,
    line15: scheduleDLine15,
    line16: scheduleDLine16,
    line21: scheduleDLine21,
    ...(ledgerCapitalGains ? { ledgerLines: ledgerCapitalGains.lines ?? null } : {}),
  };

  // Self-employment income (Schedule C net profit)
  let schedCNetProfit = 0;
  if (taxReturn.selfEmployment) {
    const se = taxReturn.selfEmployment;
    const totalExpenses = Object.values(se.expenses).reduce((sum, v) => sum + v, 0);
    const grossProfit = se.grossReceipts - se.costOfGoodsSold;
    schedCNetProfit = round2(grossProfit - totalExpenses - se.homeOfficeDeduction);
    wp.push({
      line: "schedC.31",
      value: schedCNetProfit,
      explanation: `Schedule C net profit: $${se.grossReceipts} gross - $${se.costOfGoodsSold} COGS - $${totalExpenses.toFixed(2)} expenses - $${se.homeOfficeDeduction} home office`,
    });
  }

  // 1099-NEC income (Schedule 1 line 3 if no Schedule C, otherwise flows through Schedule C)
  const nec1099Total = round2(
    taxReturn.income1099.nec.reduce((sum, f) => sum + f.nonemployeeCompensation, 0)
  );

  // Other income: unemployment, state refund, misc
  const unemploymentComp = round2(
    taxReturn.income1099.g.reduce((sum, f) => sum + (f.unemploymentCompensation || 0), 0)
  );
  const miscIncome = round2(
    taxReturn.income1099.misc.reduce((sum, f) => sum + (f.otherIncome || 0) + (f.rents || 0) + (f.royalties || 0), 0)
  );

  // HSA taxable distributions
  let hsaTaxableDistributions = 0;
  if (taxReturn.hsa && taxReturn.hsa.distributions > 0) {
    const excessDist = Math.max(0, taxReturn.hsa.distributions - taxReturn.hsa.qualifiedExpenses);
    if (taxReturn.hsa.distributionCode === 1 || taxReturn.hsa.distributionCode === 2) {
      hsaTaxableDistributions = round2(excessDist);
    }
  }

  // Other investment income (Schedule 1 line 8z) — treated as net investment
  // income for Form 8960 as well; the work paper below records that judgment.
  const otherInvestmentIncome = round2(taxReturn.otherInvestmentIncome || 0);

  // Total other income (Schedule 1 part I). The capital gain is NOT part of this:
  // it belongs on 1040 line 7, not on Schedule 1.
  const otherIncomeSchedule1 = round2(
    schedCNetProfit + nec1099Total + unemploymentComp + miscIncome +
    hsaTaxableDistributions + otherInvestmentIncome
  );

  // Total income (1040 line 9)
  const totalIncome = round2(
    totalWages + taxableInterest + ordinaryDividends + netCapitalGain + otherIncomeSchedule1
  );
  wp.push({
    line: "1040.9",
    value: totalIncome,
    explanation: "Total income: wages + interest + dividends + 1040 line 7 net capital gain + Schedule 1 other income",
  });

  // --- ADJUSTMENTS (Schedule 1 Part II) ---

  // HSA deduction (ONLY personal contributions, NOT employer W-2 code W)
  let hsaDeduction = 0;
  if (taxReturn.hsa) {
    const employerContrib = getW2CodeWAmount(taxReturn.w2s);
    const maxContrib = tables.hsaLimits[taxReturn.hsa.coverageType];
    const catchUp = taxReturn.hsa.catchUp55 ? tables.hsaLimits.catchUp55 : 0;
    const totalLimit = maxContrib + catchUp;
    const remainingRoom = Math.max(0, totalLimit - employerContrib);
    hsaDeduction = round2(Math.min(taxReturn.hsa.personalContributions, remainingRoom));
    wp.push({
      line: "schedule1.13",
      value: hsaDeduction,
      explanation: `HSA deduction: personal contributions $${taxReturn.hsa.personalContributions} ` +
        `(limit $${totalLimit}, employer already contributed $${employerContrib} via W-2 code W — NOT deductible)`,
    });
  }

  // Educator expenses
  let educatorExpenseDeduction = 0;
  if (taxReturn.deductions.educatorExpenses.length > 0) {
    for (const ed of taxReturn.deductions.educatorExpenses) {
      if (ed.k12School && ed.hoursPerYear >= 900) {
        educatorExpenseDeduction += Math.min(ed.amount, tables.educatorExpenseLimit);
        wp.push({
          line: "schedule1.11",
          value: Math.min(ed.amount, tables.educatorExpenseLimit),
          explanation: `Educator expense: ${ed.name} (${ed.role}, ${ed.hoursPerYear}hrs) — $${Math.min(ed.amount, tables.educatorExpenseLimit)} (max $${tables.educatorExpenseLimit})`,
        });
      } else {
        wp.push({
          line: "schedule1.11",
          value: 0,
          explanation: `Educator expense DISQUALIFIED: ${ed.name} — ${!ed.k12School ? "not K-12" : `only ${ed.hoursPerYear} hours (need 900+)`}`,
        });
      }
    }
    educatorExpenseDeduction = round2(educatorExpenseDeduction);
  }

  // Self-employment tax deduction (deductible half of SE tax)
  let seTaxDeduction = 0;
  let seTax = 0;
  let seEarningsForMedicare = 0;
  if (schedCNetProfit > 0 || nec1099Total > 0) {
    const seIncome = schedCNetProfit + nec1099Total;
    const seRate = needTable(tables, tables.selfEmploymentTaxRate, "selfEmploymentTaxRate");
    const ssWageBase = needTable(tables, tables.ssWageBase, "ssWageBase");
    const ssRate = needTable(tables, tables.ssTaxRate, "ssTaxRate");
    const seEarnings = round2(seIncome * seRate);
    seEarningsForMedicare = Math.max(0, seEarnings);
    const ssSeTax = round2(Math.min(seEarnings, ssWageBase) * ssRate * 2);
    const medicareSeTax = round2(seEarnings * tables.medicareTaxRate * 2);
    seTax = round2(ssSeTax + medicareSeTax);
    seTaxDeduction = round2(seTax / 2);
    wp.push({
      line: "schedule1.15",
      value: seTaxDeduction,
      explanation: `Deductible half of SE tax: $${seTax} / 2 = $${seTaxDeduction} (SE income: $${seIncome})`,
    });
  }

  // IRA deduction
  const iraDeduction = round2(taxReturn.deductions.iraContributions || 0);

  // Student loan interest deduction — the phase-out is keyed on MAGI: total income
  // less every other adjustment (HSA, educator expenses, the deductible half of SE
  // tax, the IRA deduction) but not the student-loan deduction itself, so this block
  // runs after those adjustments are known.
  let studentLoanDeduction = 0;
  if (taxReturn.deductions.studentLoanInterest) {
    if (fs === "mfs") {
      // Married filing separately is not allowed this deduction.
      wp.push({
        line: "schedule1.21",
        value: 0,
        explanation: "Student loan interest: married filing separately is not allowed — deduction is $0",
      });
    } else {
      const raw = Math.min(taxReturn.deductions.studentLoanInterest, tables.studentLoanInterestMax);
      const phaseout = tables.studentLoanPhaseout[fs] || tables.studentLoanPhaseout.single;
      const prelimAgi = round2(
        totalIncome - hsaDeduction - educatorExpenseDeduction - seTaxDeduction - iraDeduction
      );
      studentLoanDeduction = round2(applyPhaseout(raw, prelimAgi, phaseout.start, phaseout.end));
      wp.push({
        line: "schedule1.21",
        value: studentLoanDeduction,
        explanation: `Student loan interest: $${taxReturn.deductions.studentLoanInterest} paid, ` +
          `capped at $${tables.studentLoanInterestMax}, ` +
          `${studentLoanDeduction < raw ? `phaseout applied (MAGI ~$${prelimAgi})` : "no phaseout"}`,
      });
    }
  }

  // Total adjustments (Schedule 1 line 26 / 1040 line 10)
  const totalAdjustments = round2(
    educatorExpenseDeduction + hsaDeduction + studentLoanDeduction + seTaxDeduction + iraDeduction
  );
  wp.push({
    line: "1040.10",
    value: totalAdjustments,
    explanation: `Total adjustments: educator $${educatorExpenseDeduction} + HSA $${hsaDeduction} + student loan $${studentLoanDeduction} + SE tax $${seTaxDeduction} + IRA $${iraDeduction}`,
  });

  // --- AGI ---
  const agi = round2(totalIncome - totalAdjustments);
  wp.push({ line: "1040.11", value: agi, explanation: `AGI = $${totalIncome} total income - $${totalAdjustments} adjustments` });

  // --- AGE 65+ (one verdict, used by the senior part and the standard deduction) ---
  // A saved date of birth decides; the over-65 flag is used only when no date of
  // birth is saved. The same verdicts are below and in the Schedule 1-A block.
  const ss = taxReturn.specialSituations;
  const taxpayerAge = isAge65(taxReturn.taxpayer, ss.over65Taxpayer, taxReturn.taxYear);
  const spouseAge = isAge65(taxReturn.spouse, ss.over65Spouse, taxReturn.taxYear);
  for (const [who, verdict] of [["taxpayer", taxpayerAge], ["spouse", spouseAge]]) {
    if (!verdict.mismatch) continue;
    wp.push({
      line: "age65.mismatch",
      value: verdict.is65 ? 1 : 0,
      explanation: `The ${who}'s 65+ box and the saved date of birth (${verdict.dateOfBirth}) do not agree: ` +
        `the date of birth was used, so the ${who} is ${verdict.is65 ? "" : "not "}65 by the end of ` +
        `${taxReturn.taxYear}.`,
    });
  }

  // --- SCHEDULE 1-A (additional deductions taken after AGI) ---
  // The part starts with TY2025: a year that carries no table for it reports the
  // part as unavailable and nothing below runs. Nothing here touches AGI, so the
  // credits and the investment income tax keep reading the same figure.
  const sched1ATable = tables.schedule1A;
  const sched1AMagi = round2(agi + (taxReturn.foreignEarnedIncomeExclusion || 0));
  const sched1AInput = taxReturn.schedule1A || {};
  let schedule1A;
  let sched1ATotal = 0;

  if (!sched1ATable) {
    schedule1A = { total: 0, available: false };
  } else {
    // Only a joint return reads the "mfj" figures; every other status, married
    // filing separately included, reads "default".
    const jointOnly = fs === "mfj";
    const figureFor = (entry) => (jointOnly ? entry.mfj : entry.default);

    // Part V — senior deduction: one amount per eligible person, reduced once by
    // the same 6% of MAGI over the threshold.
    const seniorTable = sched1ATable.senior;
    const seniorThreshold = figureFor(seniorTable.threshold);
    const bornBefore = `${taxReturn.taxYear - 64}-01-02`;
    const seniorPeople = [];
    if (fs !== "mfs") {
      if (taxpayerAge.is65) {
        seniorPeople.push("the taxpayer");
      }
      if (jointOnly && spouseAge.is65) {
        seniorPeople.push("the spouse");
      }
    }
    const seniorReduction = round2(seniorTable.rate * Math.max(0, sched1AMagi - seniorThreshold));
    const seniorPerPerson = Math.max(0, round2(seniorTable.amount - seniorReduction));
    const seniorAmount = round2(seniorPerPerson * seniorPeople.length);
    let seniorWhy;
    if (fs === "mfs") {
      seniorWhy = "married filing separately is not allowed this part";
    } else if (seniorPeople.length === 0) {
      seniorWhy = `no one on this return is 65 by the end of the year (born before ${bornBefore})`;
    } else if (seniorPerPerson === 0) {
      seniorWhy = `the phase-out took the whole amount (MAGI $${sched1AMagi} is over $${seniorThreshold})`;
    } else {
      seniorWhy = `${seniorPeople.length} eligible (${seniorPeople.join(" and ")}), ` +
        `$${seniorTable.amount} each less ${round2(seniorTable.rate * 100)}% of the $${Math.max(0, round2(sched1AMagi - seniorThreshold))} ` +
        `by which MAGI $${sched1AMagi} is over $${seniorThreshold} = $${seniorReduction} off each, ` +
        `so $${seniorPerPerson} each`;
    }
    wp.push({
      line: "schedule1A.senior",
      value: seniorAmount,
      explanation: `Schedule 1-A senior deduction: ${seniorWhy} = $${seniorAmount}`,
    });

    // Part II — qualified tips: the manual amount, plus code TP from TY2026 on,
    // and only when the occupation is flagged as customarily tipped.
    const tipsTable = sched1ATable.tips;
    const tipsThreshold = figureFor(tipsTable.threshold);
    const tipsCodeAmount = getW2CodeSum(taxReturn.w2s, "TP");
    const tipsFromW2 = taxReturn.taxYear >= 2026 ? tipsCodeAmount : 0;
    const tipsEntered = round2((sched1AInput.tips || 0) + tipsFromW2);
    const tipsCountable = sched1AInput.tipsQualifiedOccupation ? tipsEntered : 0;
    const tipsCapped = Math.min(tipsCountable, tipsTable.cap);
    const tipsSteps = Math.floor(Math.max(0, sched1AMagi - tipsThreshold) / tipsTable.step);
    const tipsReduction = round2(tipsSteps * tipsTable.reductionPerStep);
    const tipsAmount = fs === "mfs" ? 0 : Math.max(0, round2(tipsCapped - tipsReduction));
    // A 2026 W-2 already carries the qualified tips in box 12 code TP, so the
    // note says not to type them in by hand as well.
    const tipsBox12Note = taxReturn.taxYear >= 2026 && tipsCodeAmount > 0
      ? " Tips already on a W-2 (box 12 code TP) are counted automatically: do not enter them again by hand."
      : "";
    let tipsWhy;
    if (fs === "mfs") {
      tipsWhy = "married filing separately is not allowed this part";
    } else if (!sched1AInput.tipsQualifiedOccupation) {
      tipsWhy = "a qualified tipped occupation is required for tips to count, and it is not flagged";
    } else if (tipsEntered === 0) {
      tipsWhy = "no qualified tips are entered";
    } else if (tipsCapped === 0) {
      tipsWhy = "the phase-out took the whole amount";
    } else {
      tipsWhy = `$${tipsCapped} of tips` +
        (tipsCapped < tipsEntered ? ` (the $${tipsEntered} entered is over the $${tipsTable.cap} limit)` : "") +
        (tipsReduction > 0
          ? ` less $${tipsReduction} for ${tipsSteps} full $${tipsTable.step} step(s) of MAGI $${sched1AMagi} over $${tipsThreshold}`
          : " with no phase-out");
    }
    if (taxReturn.taxYear < 2026 && tipsCodeAmount > 0) {
      tipsWhy += `; a ${taxReturn.taxYear} W-2 has no code TP, so any qualified tips are entered by hand (manual entry)`;
    }
    wp.push({
      line: "schedule1A.tips",
      value: tipsAmount,
      explanation: `Schedule 1-A tips deduction: ${tipsWhy} = $${tipsAmount}.${tipsBox12Note}`,
    });

    // Part III — overtime premium: the manual amount, plus code TT from TY2026 on.
    const overtimeTable = sched1ATable.overtime;
    const overtimeThreshold = figureFor(overtimeTable.threshold);
    const overtimeCap = figureFor(overtimeTable.cap);
    const overtimeCodeAmount = getW2CodeSum(taxReturn.w2s, "TT");
    const overtimeFromW2 = taxReturn.taxYear >= 2026 ? overtimeCodeAmount : 0;
    const overtimeEntered = round2((sched1AInput.overtimePremium || 0) + overtimeFromW2);
    const overtimeCapped = Math.min(overtimeEntered, overtimeCap);
    const overtimeSteps = Math.floor(Math.max(0, sched1AMagi - overtimeThreshold) / overtimeTable.step);
    const overtimeReduction = round2(overtimeSteps * overtimeTable.reductionPerStep);
    const overtimeAmount = fs === "mfs" ? 0 : Math.max(0, round2(overtimeCapped - overtimeReduction));
    let overtimeWhy;
    if (fs === "mfs") {
      overtimeWhy = "married filing separately is not allowed this part";
    } else if (overtimeEntered === 0) {
      overtimeWhy = "no overtime premium is entered";
    } else if (overtimeCapped === 0) {
      overtimeWhy = "the phase-out took the whole amount";
    } else {
      overtimeWhy = `$${overtimeCapped} of premium` +
        (overtimeCapped < overtimeEntered ? ` (the $${overtimeEntered} entered is over the $${overtimeCap} limit for this filing status)` : "") +
        (overtimeReduction > 0
          ? ` less $${overtimeReduction} for ${overtimeSteps} full $${overtimeTable.step} step(s) of MAGI $${sched1AMagi} over $${overtimeThreshold}`
          : " with no phase-out");
    }
    if (taxReturn.taxYear < 2026 && overtimeCodeAmount > 0) {
      overtimeWhy += `; a ${taxReturn.taxYear} W-2 has no code TT, so the premium is entered by hand (manual entry)`;
    }
    wp.push({
      line: "schedule1A.overtime",
      value: overtimeAmount,
      explanation: `Schedule 1-A overtime deduction: ${overtimeWhy} = $${overtimeAmount}`,
    });

    // Part IV — car-loan interest. The conditions come before the arithmetic, and
    // the phase-out moves in 1,000 portions, so it rounds up.
    const carTable = sched1ATable.carLoan;
    const carThreshold = figureFor(carTable.threshold);
    const carLoan = sched1AInput.carLoan;
    const carProblems = [];
    if (!carLoan) {
      carProblems.push("no car-loan interest is entered");
    } else {
      const vin = String(carLoan.vin || "").trim();
      if (!vin) {
        carProblems.push("the VIN is missing");
      } else if (vin.length !== 17) {
        carProblems.push("the VIN is not 17 characters long");
      }
      if (!carLoan.isNew) carProblems.push("the vehicle is not new (original use does not begin with the taxpayer)");
      if (!carLoan.usFinalAssembly) carProblems.push("final assembly was not in the US");
      if (!carLoan.purchasedAfter2024) carProblems.push("the debt was not taken after 2024");
      // The facts no document shows have to come from the person: without the
      // confirmation the part gives nothing.
      if (!carLoan.eligibilityConfirmed) {
        carProblems.push(
          "the conditions need confirmation: first lien, personal use, purchase (not lease or refinance) " +
          "and vehicle class/weight"
        );
      }
    }
    const carSteps = Math.ceil(Math.max(0, sched1AMagi - carThreshold) / carTable.step);
    const carReduction = round2(carSteps * carTable.reductionPerStep);
    const carCapped = carLoan ? Math.min(carLoan.interest, carTable.cap) : 0;
    const carAmount = carProblems.length === 0
      ? Math.max(0, round2(carCapped - carReduction))
      : 0;
    let carWhy;
    if (carProblems.length > 0) {
      carWhy = carProblems.join("; ");
    } else if (carCapped === 0) {
      carWhy = "the phase-out took the whole amount";
    } else {
      carWhy = `$${carCapped} of interest` +
        (carCapped < carLoan.interest ? ` (the $${carLoan.interest} paid is over the $${carTable.cap} limit)` : "") +
        (carReduction > 0
          ? ` less $${carReduction} for ${carSteps} $${carTable.step} portion(s) of MAGI $${sched1AMagi} over $${carThreshold}`
          : " with no phase-out");
    }
    wp.push({
      line: "schedule1A.carLoan",
      value: carAmount,
      explanation: `Schedule 1-A car-loan interest deduction: ${carWhy} = $${carAmount}`,
    });

    sched1ATotal = round2(seniorAmount + tipsAmount + overtimeAmount + carAmount);
    schedule1A = {
      available: true,
      magi: sched1AMagi,
      senior: { eligiblePersons: seniorPeople.length, perPerson: seniorPerPerson, amount: seniorAmount },
      tips: { amount: tipsAmount },
      overtime: { amount: overtimeAmount },
      carLoan: { amount: carAmount },
      total: sched1ATotal,
    };
    wp.push({
      line: "schedule1A.total",
      value: sched1ATotal,
      explanation: sched1ATotal > 0
        ? `Schedule 1-A total: senior $${seniorAmount} + tips $${tipsAmount} + overtime $${overtimeAmount} + ` +
          `car-loan interest $${carAmount} = $${sched1ATotal}, taken after AGI $${agi}, which it does not change`
        : `Schedule 1-A total: $0 — no part gives an amount (senior $${seniorAmount}, tips $${tipsAmount}, ` +
          `overtime $${overtimeAmount}, car-loan interest $${carAmount})`,
    });
  }

  // --- DEDUCTIONS ---

  // Standard deduction
  let standardDeduction = tables.standardDeduction[fs] || tables.standardDeduction.single;
  // Additional standard deduction for age 65+ and blind — amount comes from the tables.
  // The 65+ part reads the same verdicts as the senior deduction (a date of birth
  // decides, the flag stands in for a missing one), so it works for a year whose
  // tables carry no Schedule 1-A part (TY2024).
  const additionalAmount = () => {
    const addl = needTable(tables, tables.additionalStandardDeduction, "additionalStandardDeduction");
    return needTable(tables, addl[fs], "additionalStandardDeduction." + fs);
  };
  if (fs === "single" || fs === "hoh") {
    if (taxpayerAge.is65) standardDeduction += additionalAmount();
    if (ss.blindTaxpayer) standardDeduction += additionalAmount();
  } else {
    if (taxpayerAge.is65) standardDeduction += additionalAmount();
    if (ss.blindTaxpayer) standardDeduction += additionalAmount();
    if (spouseAge.is65) standardDeduction += additionalAmount();
    if (ss.blindSpouse) standardDeduction += additionalAmount();
  }

  // Itemized deductions — SALT cap, reduced over AGI above the phaseout threshold
  const isMfs = fs === "mfs";
  const saltTable = needTable(tables, tables.saltCap, "saltCap");
  const saltPhaseoutStart = saltTable.phaseoutStart;
  let saltCap;
  if (saltPhaseoutStart && typeof saltPhaseoutStart === "object") {
    const jointThreshold = needTable(tables, saltPhaseoutStart.default, "saltCap.phaseoutStart.default");
    // Married filing separately takes one half of the threshold and one half of the limitation.
    const saltThreshold = isMfs ? jointThreshold / 2 : jointThreshold;
    let limitation = needTable(tables, saltTable.default, "saltCap.default");
    if (agi > saltThreshold) {
      const saltFloor = needTable(tables, saltTable.floor?.default, "saltCap.floor.default");
      const phaseoutRate = needTable(tables, saltTable.phaseoutRate, "saltCap.phaseoutRate");
      limitation = Math.max(saltFloor, limitation - phaseoutRate * (agi - saltThreshold));
    }
    saltCap = isMfs ? limitation / 2 : limitation;
  } else {
    saltCap = isMfs
      ? needTable(tables, saltTable.mfs, "saltCap.mfs")
      : needTable(tables, saltTable.default, "saltCap.default");
  }
  const itemizedSalt = Math.min(taxReturn.deductions.saltTaxes || 0, saltCap);
  const medicalFloor = round2(agi * 0.075);
  const medicalDeduction = Math.max(0, (taxReturn.deductions.medicalExpenses || 0) - medicalFloor);
  const itemizedTotal = round2(
    medicalDeduction +
    itemizedSalt +
    (taxReturn.deductions.mortgageInterest || 0) +
    (taxReturn.deductions.charitableDonations || 0) +
    (taxReturn.deductions.otherItemized || 0)
  );

  const usesItemized = itemizedTotal > standardDeduction;
  const chosenDeduction = usesItemized ? itemizedTotal : standardDeduction;
  wp.push({
    line: "1040.12",
    value: chosenDeduction,
    explanation: usesItemized
      ? `Itemized deduction: $${itemizedTotal} (medical $${medicalDeduction}, SALT $${itemizedSalt}, mortgage $${taxReturn.deductions.mortgageInterest || 0}, charity $${taxReturn.deductions.charitableDonations || 0})`
      : `Standard deduction: $${standardDeduction} (${fs})`,
  });

  // QBI deduction (simplified — 20% of qualified business income, subject to limits)
  let qbiDeduction = 0;
  if (schedCNetProfit > 0) {
    const qbiRate = needTable(tables, tables.qualifiedBusinessIncomeDeduction, "qualifiedBusinessIncomeDeduction");
    // Simplified: 20% of QBI or 20% of taxable income before QBI, whichever is less.
    // The Schedule 1-A total is subtracted here too, because it is taken after AGI
    // and before the QBI deduction.
    const taxableBeforeQbi = Math.max(0, agi - chosenDeduction - sched1ATotal);
    qbiDeduction = roundDown(Math.min(
      schedCNetProfit * qbiRate,
      taxableBeforeQbi * qbiRate
    ));
    wp.push({
      line: "1040.13",
      value: qbiDeduction,
      explanation: `QBI deduction: 20% of the lower of the Schedule C net profit $${schedCNetProfit} ` +
        `and the taxable income before QBI $${taxableBeforeQbi} (AGI $${agi} - deduction $${chosenDeduction}` +
        `${sched1ATotal > 0 ? ` - Schedule 1-A $${sched1ATotal}` : ""}) = $${qbiDeduction}`,
    });
  }

  // Taxable income (1040 line 15). The return line is floored at zero; the
  // unfloored figure is what the Capital Loss Carryover Worksheet starts from.
  const rawTaxableIncome = roundDown(agi - chosenDeduction - qbiDeduction - sched1ATotal);
  const taxableIncome = roundDown(Math.max(0, rawTaxableIncome));
  wp.push({
    line: "1040.15",
    value: taxableIncome,
    explanation: `Taxable income = $${agi} AGI - $${chosenDeduction} deduction - $${qbiDeduction} QBI` +
      `${sched1ATotal > 0 ? ` - $${sched1ATotal} Schedule 1-A` : ""}` +
      `${rawTaxableIncome < 0 ? ` (unfloored $${rawTaxableIncome}, floored at 0)` : ""}`,
  });

  // --- CAPITAL LOSS CARRYOVER WORKSHEET (only after a net capital loss) ---
  // Line 1 is the prior-year taxable income as it would have been without the
  // zero floor, so a low-income year absorbs less of the loss.
  let capitalLossCarryoverOut = { shortTerm: 0, longTerm: 0 };
  if (scheduleDLine16 < 0) {
    const cw1 = rawTaxableIncome;
    const cw2 = Math.abs(scheduleDLine21);
    const cw3 = Math.max(0, round2(cw1 + cw2));
    const cw4 = Math.min(cw2, cw3);

    const cw5 = scheduleDLine7 < 0 ? -scheduleDLine7 : 0;
    let cw6 = 0;
    let cw7 = 0;
    let cw8 = 0;
    if (cw5 > 0) {
      cw6 = Math.max(0, scheduleDLine15);
      cw7 = round2(cw4 + cw6);
      cw8 = Math.max(0, round2(cw5 - cw7));
    }

    let cw9 = 0;
    let cw10 = 0;
    let cw11 = 0;
    let cw12 = 0;
    let cw13 = 0;
    if (scheduleDLine15 < 0) {
      cw9 = -scheduleDLine15;
      cw10 = Math.max(0, scheduleDLine7);
      cw11 = Math.max(0, round2(cw4 - cw5));
      cw12 = round2(cw10 + cw11);
      cw13 = Math.max(0, round2(cw9 - cw12));
    }

    capitalLossCarryoverOut = { shortTerm: cw8, longTerm: cw13 };
    wp.push({
      line: "capitalLossCarryover",
      value: round2(cw8 + cw13),
      explanation: `Capital Loss Carryover Worksheet: line 1 $${cw1} (unfloored taxable income), line 2 $${cw2} (loss allowed), ` +
        `line 3 $${cw3}, line 4 $${cw4}; short-term lines 5-8: $${cw5} / $${cw6} / $${cw7} / $${cw8}; ` +
        `long-term lines 9-13: $${cw9} / $${cw10} / $${cw11} / $${cw12} / $${cw13}. ` +
        `Carry forward to next year: short-term $${cw8}, long-term $${cw13}`,
    });
  }

  // --- TAX COMPUTATION ---

  const brackets = tables.brackets[fs] || tables.brackets.single;

  // The preferential slice of the income is the qualified dividends plus the
  // capital gain: the smaller of Schedule D lines 15 and 16, never below zero.
  const preferentialAmount = Math.max(0, Math.min(scheduleD.line15, scheduleD.line16));

  let bracketTax;
  if (qualifiedDividends > 0 || preferentialAmount > 0) {
    const cgRates = needTable(tables, tables.capitalGainsRates, "capitalGainsRates");
    const cgRate15 = needTable(tables, cgRates.rates?.[1], "capitalGainsRates.rates[1]");
    const cgRate20 = needTable(tables, cgRates.rates?.[2], "capitalGainsRates.rates[2]");
    const rate0Max = needTable(
      tables,
      cgRates.rate0Threshold?.[fs] ?? cgRates.rate0Threshold?.single,
      "capitalGainsRates.rate0Threshold." + fs
    );
    const rate15Max = needTable(
      tables,
      cgRates.rate15Threshold?.[fs] ?? cgRates.rate15Threshold?.single,
      "capitalGainsRates.rate15Threshold." + fs
    );

    // Qualified Dividends and Capital Gain Tax Worksheet, lines 1-25.
    const w1 = taxableIncome;
    const w2 = qualifiedDividends;
    const w3 = preferentialAmount;
    const w4 = round2(w2 + w3);
    const w5 = Math.max(0, round2(w1 - w4));
    const w6 = rate0Max;
    const w7 = Math.min(w1, w6);
    const w8 = Math.min(w5, w7);
    const w9 = round2(w7 - w8);              // amount taxed at the 0% rate
    const w10 = Math.min(w1, w4);
    const w11 = w9;
    const w12 = round2(w10 - w11);
    const w13 = rate15Max;
    const w14 = Math.min(w1, w13);
    const w15 = round2(w5 + w9);
    const w16 = Math.max(0, round2(w14 - w15));
    const w17 = Math.min(w12, w16);
    const w18 = round2(w17 * cgRate15);
    const w19 = round2(w9 + w17);
    const w20 = Math.max(0, round2(w10 - w19));
    const w21 = round2(w20 * cgRate20);
    const w22 = taxFromTable(w5, brackets);
    const w23 = round2(w18 + w21 + w22);
    const w24 = taxFromTable(w1, brackets);
    bracketTax = Math.min(w23, w24);          // worksheet line 25

    wp.push({
      line: "1040.16",
      value: bracketTax,
      explanation:
        `Qualified Dividends and Capital Gain Tax Worksheet: preferential income $${w4} ` +
        `(line 4: qualified dividends $${w2} + net capital gain $${w3}); ` +
        `$${w9} falls in the 0% band (lines 6-9), line 18 $${w18} at the middle rate, line 21 $${w21} at the top rate; ` +
        `line 22 tax on $${w5}${w5 < TAX_TABLE_LIMIT ? " from the Tax Table" : " from the brackets"} = $${w22}; ` +
        `line 23 = $${w23}; line 24 tax on $${w1}${w1 < TAX_TABLE_LIMIT ? " from the Tax Table" : " from the brackets"} = $${w24}; ` +
        `line 25 takes the smaller = $${bracketTax}`,
    });
  } else {
    bracketTax = taxFromTable(taxableIncome, brackets);
    const usedTable = taxableIncome < TAX_TABLE_LIMIT;
    wp.push({
      line: "1040.16",
      value: bracketTax,
      explanation: usedTable
        ? `Tax Table on $${taxableIncome} (${fs}): $${bracketTax}`
        : `Bracket tax on $${taxableIncome} (${fs}): $${bracketTax}`,
    });
  }

  // Self-employment tax (Schedule SE, reported on Schedule 2)
  // Already calculated above as seTax

  // Additional Medicare tax (Form 8959): Part I on the Medicare wages, then
  // Part II on the self-employment earnings against the threshold left over.
  const medicareThresholds = needTable(tables, tables.additionalMedicareThreshold, "additionalMedicareThreshold");
  const medicareThreshold = needTable(tables, medicareThresholds[fs], "additionalMedicareThreshold." + fs);
  const additionalMedicareRate = needTable(tables, tables.additionalMedicareRate, "additionalMedicareRate");
  const medicareTaxRate = needTable(tables, tables.medicareTaxRate, "medicareTaxRate");
  const totalMedicareWages = round2(taxReturn.w2s.reduce((sum, w) => sum + w.medicareWages, 0));

  const wagesAdditionalMedicare = totalMedicareWages > medicareThreshold
    ? round2((totalMedicareWages - medicareThreshold) * additionalMedicareRate)
    : 0;
  if (wagesAdditionalMedicare > 0) {
    wp.push({
      line: "schedule2.11",
      value: wagesAdditionalMedicare,
      explanation: `Additional Medicare tax on Medicare wages: ($${totalMedicareWages} - $${medicareThreshold}) × ${round2(additionalMedicareRate * 100)}%`,
    });
  }

  // Form 8959 lines 8-13: the self-employment earnings are measured against the
  // part of the threshold the Medicare wages did not use up.
  const seThresholdRemaining = Math.max(0, round2(medicareThreshold - totalMedicareWages));
  const seMedicareBase = Math.max(0, round2(seEarningsForMedicare - seThresholdRemaining));
  const seAdditionalMedicare = round2(additionalMedicareRate * seMedicareBase);
  if (seAdditionalMedicare > 0) {
    wp.push({
      line: "schedule2.11.se",
      value: seAdditionalMedicare,
      explanation: `Additional Medicare tax on self-employment income (Form 8959 lines 8-13): ` +
        `SE earnings $${seEarningsForMedicare} - $${seThresholdRemaining} of the $${medicareThreshold} threshold left after ` +
        `Medicare wages $${totalMedicareWages} = $${seMedicareBase}, × ${round2(additionalMedicareRate * 100)}% = $${seAdditionalMedicare}`,
    });
  }
  const additionalMedicareTax = round2(wagesAdditionalMedicare + seAdditionalMedicare);

  // Net investment income tax (Form 8960, 26 USC 1411)
  const niitRate = needTable(tables, tables.netInvestmentIncomeTaxRate, "netInvestmentIncomeTaxRate");
  const niitThresholds = needTable(
    tables,
    tables.netInvestmentIncomeTaxThreshold,
    "netInvestmentIncomeTaxThreshold"
  );
  const niitThreshold = needTable(tables, niitThresholds[fs], "netInvestmentIncomeTaxThreshold." + fs);
  const foreignEarnedIncomeExclusion = round2(taxReturn.foreignEarnedIncomeExclusion || 0);
  const niitMagi = round2(agi + foreignEarnedIncomeExclusion);
  // Net investment income: interest, dividends, the 1040 line 7 capital gain (after
  // the loss limit, so a limited loss reduces it) and other investment income.
  // Wages, tax-exempt interest and Schedule 1-A items are not part of it.
  const niitBase = round2(taxableInterest + ordinaryDividends + netCapitalGain + otherInvestmentIncome);
  const niitExcess = Math.max(0, round2(niitMagi - niitThreshold));
  const niitTaxable = Math.min(Math.max(0, niitBase), niitExcess);
  const niitAmount = round2(niitRate * niitTaxable);
  const niitRequired = niitBase > 0 && niitMagi > niitThreshold;
  wp.push({
    line: "schedule2.12",
    value: niitAmount,
    explanation: `Net investment income tax at ${round2(niitRate * 100)}% of the smaller of net investment income $${niitBase} ` +
      `(taxable interest $${taxableInterest} + ordinary dividends $${ordinaryDividends} + 1040 line 7 $${netCapitalGain} + other investment income $${otherInvestmentIncome}) ` +
      `and MAGI $${niitMagi} - threshold $${niitThreshold} = $${niitExcess}; taxable amount $${niitTaxable}, tax $${niitAmount}`,
  });
  wp.push({
    line: "niit.deductions",
    value: 0,
    explanation: "Form 8960 lines 9a-10 (investment expenses and other deductions) are not applied on this return, " +
      "so net investment income may be overstated; leaving them out is the conservative direction",
  });
  if (otherInvestmentIncome > 0) {
    wp.push({
      line: "niit.otherInvestmentIncome",
      value: otherInvestmentIncome,
      explanation: `Counting other investment income of $${otherInvestmentIncome} (staking rewards and the like) as net investment income on Form 8960 is a judgment call: it is reported as other income on Schedule 1 line 8z and the Form 8960 instructions do not name it`,
    });
  }

  // Total tax before credits (1040 line 18)
  const totalTaxBeforeCredits = round2(bracketTax + seTax + additionalMedicareTax + niitAmount);

  // --- CREDITS ---

  // Child tax credit (Schedule 8812)
  let childTaxCredit = 0;
  let childTaxCreditRefundable = 0;
  const ctcDependents = taxReturn.dependents.filter(d => d.qualifiesForChildTaxCredit);
  if (ctcDependents.length > 0) {
    const ctc = tables.childTaxCredit;
    const rawCredit = ctcDependents.length * ctc.amount;
    const phaseoutStart = ctc.phaseoutStart[fs] || ctc.phaseoutStart.single;
    const reduction = Math.max(0, Math.ceil((agi - phaseoutStart) / 1000)) * ctc.phaseoutRate;
    const allowedCredit = Math.max(0, rawCredit - reduction);

    // Split into nonrefundable and refundable portions
    const nonrefundable = Math.min(allowedCredit, bracketTax);
    const refundable = Math.min(allowedCredit - nonrefundable, ctcDependents.length * ctc.refundableMax);
    childTaxCredit = nonrefundable;
    childTaxCreditRefundable = refundable;
    wp.push({
      line: "1040.19",
      value: allowedCredit,
      explanation: `Child tax credit: ${ctcDependents.length} qualifying children × $${ctc.amount} = $${rawCredit}${reduction > 0 ? `, phaseout -$${reduction}` : ""}`,
    });
  }

  // EITC (section 32)
  let eitc = 0;
  const eitcChildren = taxReturn.dependents.filter(d => d.qualifiesForEitc).length;
  const earnedIncome = totalWages + Math.max(0, schedCNetProfit);
  if (!tables.eitc) {
    // Earned income makes the year's figures necessary, so ask the year for the
    // table; a missing (or not-pinned) eitc key is then named. Married filing
    // separately is not eligible, and a return with no earned income does not
    // reach the credit, so those keep the work-paper skip.
    if (earnedIncome > 0 && fs !== "mfs") needTable(tables, tables.eitc, "eitc");
    wp.push({ line: "1040.27", value: 0, explanation: "EITC not computed: no table for " + tables.year });
  } else {
    const eitcTable = tables.eitc;
    const eitcFs = (fs === "mfj") ? "mfj" : "single";

    // Section 32: the credit phases in at a rate until the maximum is reached at
    // earnedIncomeAmount, then phases out from phaseoutStart. The EIC table is
    // read at the midpoint of each $50 band, hence band().
    const band = (amount) => Math.floor(amount / 50) * 50 + 25;
    const childKey = String(Math.min(eitcChildren, eitcTable.maxChildren ?? 3));
    const incomeLimit = needTable(tables, eitcTable.incomeLimit?.[eitcFs]?.[childKey], "eitc.incomeLimit." + eitcFs);
    const phaseoutStart = needTable(tables, eitcTable.phaseoutStart?.[eitcFs]?.[childKey], "eitc.phaseoutStart." + eitcFs);
    const creditRate = needTable(tables, eitcTable.creditRate?.[childKey], "eitc.creditRate");
    const phaseoutRate = needTable(tables, eitcTable.phaseoutRate?.[childKey], "eitc.phaseoutRate");
    const maxCredit = needTable(tables, eitcTable.amounts?.[childKey], "eitc.amounts");
    const maxEarned = needTable(tables, eitcTable.earnedIncomeAmount?.[childKey], "eitc.earnedIncomeAmount");
    const investmentIncomeLimit = needTable(tables, eitcTable.investmentIncomeLimit, "eitc.investmentIncomeLimit");
    // Disqualified investment income: taxable and tax-exempt interest, dividends
    // and net capital gain. Exactly at the limit is still eligible.
    const investmentIncome = taxableInterest + taxExemptInterest + ordinaryDividends +
      Math.max(0, netCapitalGain);

    const eligible = fs !== "mfs" &&
      earnedIncome > 0 &&
      earnedIncome < incomeLimit &&
      agi < incomeLimit &&
      investmentIncome <= investmentIncomeLimit;

    if (eligible) {
      const eiBand = band(earnedIncome);
      const agiBand = band(Math.max(agi, earnedIncome));
      // Once the band reaches the earned income amount the phase-in is the
      // published maximum itself, not the rate applied to that amount.
      const phaseIn = eiBand >= maxEarned ? maxCredit : creditRate * eiBand;
      const reduction = phaseoutRate * Math.max(0, Math.max(agiBand, eiBand) - phaseoutStart);
      eitc = Math.max(0, Math.round(phaseIn - reduction));
      if (eitc > 0) {
        wp.push({
          line: "1040.27",
          value: eitc,
          explanation: `EITC per section 32: ${eitcChildren} qualifying children, earned income $${earnedIncome}, AGI $${agi}`,
        });
      }
    }
  }

  // Education credits (Form 8863)
  let lifetimeLearningCredit = 0;
  let americanOpportunityCredit = 0;
  let aotcRefundable = 0;
  if (taxReturn.educationCredits && taxReturn.educationCredits.length > 0) {
    const edTables = needTable(tables, tables.educationCredits, "educationCredits");
    let totalLlcExpenses = 0;

    for (const student of taxReturn.educationCredits) {
      const qualifiedExpenses = Math.max(0, student.tuitionPaid - student.scholarships);

      // Determine AOTC vs LLC eligibility
      const aotcEligible = !student.isGraduate &&
        student.isHalfTime &&
        student.yearsClaimedAotc < edTables.aotc.maxYears &&
        !student.felonyDrugConviction &&
        fs !== "mfs";

      if (aotcEligible) {
        // American Opportunity Credit: full credit on the first slice of expenses, part credit on the rest
        const fullCreditExpenses = edTables.aotc.fullCreditExpenses;
        const partialRate = edTables.aotc.partialRate;
        const aotcExpenses = Math.min(qualifiedExpenses, edTables.aotc.maxExpenses);
        let rawAotc = Math.min(aotcExpenses, fullCreditExpenses) +
          Math.max(0, aotcExpenses - fullCreditExpenses) * partialRate;
        rawAotc = round2(rawAotc);
        const phaseout = edTables.aotc.phaseout[fs] || edTables.aotc.phaseout.single;
        const aotcAfterPhaseout = round2(applyPhaseout(rawAotc, agi, phaseout.start, phaseout.end));
        americanOpportunityCredit = round2(americanOpportunityCredit + aotcAfterPhaseout);
        aotcRefundable = round2(aotcRefundable + aotcAfterPhaseout * edTables.aotc.refundableRate);
        wp.push({
          line: "8863.aotc",
          value: aotcAfterPhaseout,
          explanation: `AOTC for ${student.studentName}: $${qualifiedExpenses} qualified expenses, credit $${rawAotc}${aotcAfterPhaseout < rawAotc ? `, phaseout applied` : ""}`,
        });
      } else {
        // Lifetime Learning Credit: accumulate expenses across all LLC-eligible students
        totalLlcExpenses += qualifiedExpenses;
      }
    }

    if (totalLlcExpenses > 0 && fs !== "mfs") {
      const llcExpensesCapped = Math.min(totalLlcExpenses, edTables.llc.maxExpenses);
      const rawLlc = round2(llcExpensesCapped * edTables.llc.rate);
      const phaseout = edTables.llc.phaseout[fs] || edTables.llc.phaseout.single;
      lifetimeLearningCredit = round2(applyPhaseout(rawLlc, agi, phaseout.start, phaseout.end));
      wp.push({
        line: "8863.llc",
        value: lifetimeLearningCredit,
        explanation: `Lifetime Learning Credit: $${totalLlcExpenses} qualified expenses (capped at $${edTables.llc.maxExpenses}), ` +
          `${edTables.llc.rate * 100}% = $${rawLlc}${lifetimeLearningCredit < rawLlc ? `, phaseout applied (AGI $${agi})` : ""}`,
      });
    }
  }

  // Education credits are nonrefundable (except 40% of AOTC)
  const educationCreditNonrefundable = round2(
    lifetimeLearningCredit + americanOpportunityCredit - aotcRefundable
  );

  const totalCredits = round2(childTaxCredit + educationCreditNonrefundable);
  const totalRefundableCredits = round2(childTaxCreditRefundable + eitc + aotcRefundable);

  // Total tax after credits (1040 line 24)
  const totalTax = round2(Math.max(0, totalTaxBeforeCredits - totalCredits));
  wp.push({
    line: "1040.24",
    value: totalTax,
    explanation: `Total tax: $${totalTaxBeforeCredits} - $${totalCredits} credits = $${totalTax}`,
  });

  // --- PAYMENTS ---

  const federalWithheld = round2(
    taxReturn.w2s.reduce((sum, w) => sum + w.federalWithheld, 0) +
    taxReturn.income1099.int.reduce((sum, f) => sum + (f.federalWithheld || 0), 0) +
    taxReturn.income1099.div.reduce((sum, f) => sum + (f.federalWithheld || 0), 0) +
    taxReturn.income1099.nec.reduce((sum, f) => sum + (f.federalWithheld || 0), 0) +
    taxReturn.income1099.g.reduce((sum, f) => sum + (f.federalWithheld || 0), 0) +
    taxReturn.income1099.misc.reduce((sum, f) => sum + (f.federalWithheld || 0), 0)
  );
  wp.push({
    line: "1040.25a",
    value: federalWithheld,
    explanation: `Federal tax withheld: ${taxReturn.w2s.map((w, i) => `W-2 #${i + 1} $${w.federalWithheld}`).join(" + ")}${taxReturn.income1099.int.length > 0 ? " + 1099 withholding" : ""}`,
  });

  // Additional Medicare Tax withheld: W-2 box 6 total less the base rate on the box 5 total
  const medicareTaxWithheldTotal = round2(
    taxReturn.w2s.reduce((sum, w) => sum + w.medicareTaxWithheld, 0)
  );
  const additionalMedicareWithheld = round2(
    Math.max(0, medicareTaxWithheldTotal - totalMedicareWages * medicareTaxRate)
  );
  if (additionalMedicareWithheld > 0) {
    wp.push({
      line: "1040.25c",
      value: additionalMedicareWithheld,
      explanation: `Additional Medicare Tax withheld: W-2 box 6 total $${medicareTaxWithheldTotal} less ` +
        `${(medicareTaxRate * 100).toFixed(2)}% of box 5 total $${totalMedicareWages} (Form 8959 line 24)`,
    });
  }

  const totalPayments = round2(federalWithheld + totalRefundableCredits + additionalMedicareWithheld);
  wp.push({
    line: "1040.33",
    value: totalPayments,
    explanation: `Total payments: $${federalWithheld} withheld + $${totalRefundableCredits} refundable credits` +
      `${additionalMedicareWithheld > 0 ? ` + $${additionalMedicareWithheld} Additional Medicare Tax withheld` : ""}`,
  });

  // --- RESULT ---

  const refundOrOwed = round2(totalPayments - totalTax);
  if (refundOrOwed >= 0) {
    wp.push({ line: "1040.34", value: refundOrOwed, explanation: `Overpaid (refund): $${totalPayments} payments - $${totalTax} tax` });
  } else {
    wp.push({ line: "1040.37", value: Math.abs(refundOrOwed), explanation: `Amount owed: $${totalTax} tax - $${totalPayments} payments` });
  }

  return {
    taxYear: taxReturn.taxYear,
    filingStatus: fs,

    income: {
      totalWages,
      taxableInterest,
      taxExemptInterest,
      ordinaryDividends,
      qualifiedDividends,
      netCapitalGain,
      netShortTermGain,
      netLongTermGain,
      schedCNetProfit,
      nec1099Total,
      unemploymentComp,
      miscIncome,
      hsaTaxableDistributions,
      otherInvestmentIncome,
      otherIncomeSchedule1,
      totalIncome,
    },

    adjustments: {
      educatorExpenseDeduction,
      hsaDeduction,
      studentLoanDeduction,
      seTaxDeduction,
      iraDeduction,
      totalAdjustments,
    },

    agi,

    deduction: {
      standard: standardDeduction,
      itemized: itemizedTotal,
      usesItemized,
      chosen: chosenDeduction,
      qbiDeduction,
      schedule1A: sched1ATotal,
      medicalDeduction,
      itemizedSalt,
    },

    taxableIncome,
    rawTaxableIncome,

    tax: {
      bracketTax,
      seTax,
      additionalMedicareTax,
      niit: niitAmount,
      totalTaxBeforeCredits,
    },

    credits: {
      childTaxCredit,
      childTaxCreditRefundable,
      lifetimeLearningCredit,
      americanOpportunityCredit,
      aotcRefundable,
      eitc,
      totalCredits,
      totalRefundableCredits,
    },

    payments: {
      federalWithheld,
      additionalMedicareWithheld,
      totalPayments,
    },

    result: {
      totalTax,
      totalPayments,
      refundOrOwed,
    },

    // Schedule D lines 6-21 (the capital gain is already on 1040 line 7)
    scheduleD,

    // Schedule 1-A parts (senior, tips, overtime, car-loan interest)
    schedule1A,

    // Capital Loss Carryover Worksheet output for next year's return
    capitalLossCarryoverOut,

    // Net investment income tax (Form 8960)
    niit: {
      magi: niitMagi,
      nii: niitBase,
      threshold: niitThreshold,
      amount: niitAmount,
      required: niitRequired,
    },

    // Additional Medicare Tax (Form 8959)
    additionalMedicare: {
      wages: totalMedicareWages,
      threshold: medicareThreshold,
      amount: additionalMedicareTax,
      wagesAmount: wagesAdditionalMedicare,
      seEarnings: seEarningsForMedicare,
      seAmount: seAdditionalMedicare,
      boxSixTotal: medicareTaxWithheldTotal,
      withheldCredit: additionalMedicareWithheld,
      baseMedicareRate: medicareTaxRate,
    },

    // Amounts on the return that this engine deliberately leaves unclaimed
    notClaimed,

    // HSA details for Form 8889
    hsa: taxReturn.hsa ? {
      coverageType: taxReturn.hsa.coverageType,
      employerContributions: getW2CodeWAmount(taxReturn.w2s),
      personalContributions: taxReturn.hsa.personalContributions,
      deduction: hsaDeduction,
      distributions: taxReturn.hsa.distributions,
      qualifiedExpenses: taxReturn.hsa.qualifiedExpenses,
      taxableDistributions: hsaTaxableDistributions,
    } : null,

    // SE details for Schedule SE
    selfEmployment: (schedCNetProfit > 0 || nec1099Total > 0) ? {
      netProfit: schedCNetProfit + nec1099Total,
      seTax,
      seTaxDeduction,
    } : null,

    workPapers: wp,
  };
}
