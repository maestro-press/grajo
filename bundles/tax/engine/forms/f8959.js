/**
 * Form 8959 — Additional Medicare Tax
 *
 * Part I (Medicare wages from W-2 box 5), Part II (self-employment income) and
 * Part V (withholding reconciliation against box 6). Part III (RRTA
 * compensation) is not computed.
 */

export function mapForm8959(result, taxReturn) {
  const lines = {};
  const amt = result.additionalMedicare ?? {};

  // Part I: Additional Medicare Tax on Medicare Wages
  lines["1"] = amt.wages || 0;                                // Medicare wages and tips (W-2 box 5)
  lines["2"] = 0;                                             // Unreported tips (Form 4137)
  lines["3"] = 0;                                             // Wages with no withheld Medicare tax (Form 8919)
  lines["4"] = lines["1"] + lines["2"] + lines["3"];
  lines["5"] = amt.threshold || 0;                            // Threshold for the filing status
  lines["6"] = Math.max(0, lines["4"] - lines["5"]);
  lines["7"] = amt.wagesAmount || 0;                          // Additional Medicare Tax on the wages

  // Part II: Additional Medicare Tax on Self-Employment Income
  lines["8"] = amt.seEarnings || 0;                           // Self-employment earnings
  lines["9"] = amt.threshold || 0;                            // Threshold for the filing status
  lines["10"] = lines["4"];                                   // Medicare wages from line 4
  lines["11"] = Math.max(0, round2(lines["9"] - lines["10"]));
  lines["12"] = Math.max(0, round2(lines["8"] - lines["11"]));
  lines["13"] = amt.seAmount || 0;                            // Additional Medicare Tax on that income

  // Part III: Additional Medicare Tax on Railroad Retirement Tax Act compensation
  // — not computed
  lines["14"] = 0;
  lines["15"] = 0;
  lines["16"] = 0;
  lines["17"] = 0;

  // Part IV: total Additional Medicare Tax
  lines["18"] = (lines["7"] + lines["13"] + lines["17"]);

  // Part V: Withholding reconciliation
  lines["19"] = amt.boxSixTotal || 0;                         // Medicare tax withheld (W-2 box 6, all forms)
  lines["20"] = lines["1"];                                   // Medicare wages (line 1)
  lines["21"] = round2(lines["20"] * (amt.baseMedicareRate || 0));
  lines["22"] = Math.max(0, round2(lines["19"] - lines["21"]));
  lines["23"] = 0;                                            // RRTA additional withholding
  lines["24"] = round2(lines["22"] + lines["23"]);            // Goes into 1040 line 25c

  return lines;
}

/**
 * Round to nearest cent.
 */
function round2(n) {
  const v = Math.round(n * 100) / 100;
  return v === 0 ? 0 : v;
}