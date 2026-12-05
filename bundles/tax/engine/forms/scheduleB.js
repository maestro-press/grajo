/**
 * Schedule B — Interest and Ordinary Dividends
 *
 * Part I lists each payer's taxable interest, Part II each payer's ordinary
 * dividends, and Part III carries the foreign-account and foreign-trust answers.
 */

/**
 * Yes/No text for the Part III questions.
 */
function yesNo(value) {
  return value ? "Yes" : "No";
}

export function mapScheduleB(result, taxReturn) {
  const lines = {};

  // Part I: Interest
  const interestForms = taxReturn.income1099?.int ?? [];
  interestForms.forEach((form, i) => {
    lines[`1_${i + 1}_payer`] = form.payer;
    // A payer's line carries box 1 and box 3, so the lines add up to line 2.
    lines[`1_${i + 1}_amount`] = (form.interest || 0) + (form.usSavingsBondInterest || 0);
  });
  lines["2"] = interestForms.reduce(
    (sum, f) => sum + (f.interest || 0) + (f.usSavingsBondInterest || 0),
    0
  );
  lines["3"] = 0;                                             // Excludable interest on series EE and I bonds
  lines["4"] = result.income.taxableInterest || 0;             // Taxable interest → 1040 line 2b

  // Part II: Ordinary Dividends
  const dividendForms = taxReturn.income1099?.div ?? [];
  dividendForms.forEach((form, i) => {
    lines[`5_${i + 1}_payer`] = form.payer;
    lines[`5_${i + 1}_amount`] = form.ordinaryDividends || 0;
  });
  lines["6"] = dividendForms.reduce((sum, f) => sum + (f.ordinaryDividends || 0), 0);

  // Part III: Foreign Accounts and Trusts
  const answers = taxReturn.scheduleBAnswers;
  lines["7a"] = yesNo(answers?.foreignAccount);
  // The FBAR question is only answered on a return that reports a foreign account.
  lines["7a_fbar"] = answers?.foreignAccount ? yesNo(answers.fbarRequired) : "";
  if (answers?.foreignAccount) {
    lines["7b"] = (answers.foreignCountries ?? []).join(", ");
  }
  lines["8"] = yesNo(answers?.foreignTrust);

  return lines;
}