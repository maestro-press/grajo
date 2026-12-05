/**
 * Form 8960 — Net Investment Income Tax
 *
 * Only the lines this engine can fill: interest, dividends, the net gain from
 * dispositions (1040 line 7), other modifications, the NII total, MAGI and the
 * threshold. Rental, royalty, passthrough and investment-expense adjustments are
 * not computed, so those lines stay zero.
 */

export function mapForm8960(result, taxReturn) {
  const lines = {};
  const inc = result.income;
  const niit = result.niit ?? {};

  // Part I: Net Investment Income
  lines["1"] = inc.taxableInterest || 0;                      // Taxable interest
  lines["2"] = inc.ordinaryDividends || 0;                    // Ordinary dividends
  lines["3"] = 0;                                             // Annuities
  lines["4a"] = 0;                                            // Rental real estate and royalties
  lines["4b"] = 0;                                            // Passthrough entities
  lines["4c"] = 0;                                            // Adjustment for a non-section-1411 trade
  lines["5a"] = inc.netCapitalGain || 0;                      // Net gain/loss from dispositions (1040 line 7)
  lines["5b"] = 0;                                            // Gains and losses not subject to the tax
  lines["5c"] = 0;                                            // Partnership/S-corp adjustment
  lines["5d"] = lines["5a"];                                  // Combine lines 5a through 5c
  lines["6"] = 0;                                             // CFC and PFIC adjustments
  lines["7"] = inc.otherInvestmentIncome || 0;                // Other modifications
  lines["8"] = lines["1"] + lines["2"] + lines["5d"] + lines["7"];

  // Part II: Investment expenses and modifications
  lines["9a"] = 0;
  lines["9b"] = 0;
  lines["9c"] = 0;
  lines["9d"] = 0;
  lines["10"] = 0;
  lines["11"] = 0;
  lines["12"] = Math.max(0, niit.nii ?? 0);                    // Net investment income (line 8 - line 11)

  // Part III: Tax
  lines["13"] = niit.magi ?? 0;                               // MAGI
  lines["14"] = niit.threshold ?? 0;                          // Threshold for the filing status
  lines["15"] = Math.max(0, lines["13"] - lines["14"]);
  lines["16"] = Math.min(Math.max(0, lines["12"]), lines["15"]);
  lines["17"] = niit.amount ?? 0;                             // Net investment income tax

  return lines;
}