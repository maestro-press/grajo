/**
 * Schedule C — Profit or Loss From Business (Sole Proprietorship)
 *
 * The 1099-NEC total is business income, so it joins the business's gross
 * receipts on line 1 and reaches line 31 through the same computation. A return
 * with 1099-NEC income and no other business data still gets a Schedule C.
 */

export function mapScheduleC(result, taxReturn) {
  const se = taxReturn.selfEmployment;
  const necTotal = result.income?.nec1099Total ?? (taxReturn.income1099?.nec ?? [])
    .reduce((sum, f) => sum + (f.nonemployeeCompensation || 0), 0);

  if (!se && necTotal <= 0) return {};

  const exp = se?.expenses ?? {};
  const amount = (key) => exp[key] ?? 0;
  const totalExpenses = Object.keys(exp).reduce((sum, key) => sum + (exp[key] || 0), 0);
  const grossReceipts = (se?.grossReceipts ?? 0) + necTotal;
  const costOfGoodsSold = se?.costOfGoodsSold ?? 0;
  const homeOfficeDeduction = se?.homeOfficeDeduction ?? 0;
  const grossProfit = grossReceipts - costOfGoodsSold;

  const lines = {};

  lines["C"] = se?.businessName || "";
  lines["D"] = se?.businessCode || "";
  lines["E"] = se?.ein || "";

  lines["1"] = grossReceipts;                      // Gross receipts, including 1099-NEC income
  lines["2"] = 0;                                  // Returns and allowances
  lines["3"] = grossReceipts;                      // Line 1 - line 2
  lines["4"] = costOfGoodsSold;                    // Cost of goods sold
  lines["5"] = grossProfit;                        // Gross profit
  lines["6"] = 0;                                  // Other income
  lines["7"] = grossProfit;                        // Gross income

  // Expenses
  lines["8"] = amount("advertising");
  lines["9"] = amount("carAndTruck");
  lines["10"] = amount("commissions");
  lines["15"] = amount("insurance");
  lines["17"] = amount("legalAndProfessional");
  lines["18"] = amount("officeExpense");
  lines["20b"] = amount("rentOrLease");
  lines["22"] = amount("supplies");
  lines["25"] = amount("utilities");
  lines["27a"] = amount("other");
  lines["27b"] = totalExpenses;                    // Total expenses before home office
  lines["28"] = totalExpenses;

  lines["29"] = grossProfit - totalExpenses;       // Tentative profit
  lines["30"] = homeOfficeDeduction;               // Home office deduction
  lines["31"] = (result.income.schedCNetProfit || 0) + necTotal;

  return lines;
}