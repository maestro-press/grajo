/**
 * Schedule 2 — Additional Taxes
 *
 * Part II only: the additional taxes this engine computes (self-employment tax,
 * Additional Medicare Tax and the net investment income tax). Part I (AMT and the
 * excess advance premium tax credit repayment) is not supported.
 */

export function mapSchedule2(result, taxReturn) {
  const lines = {};
  const tx = result.tax;

  // Part I: not computed by this engine.
  lines["1"] = 0;
  lines["2"] = 0;
  lines["3"] = 0;
  lines["4"] = tx.seTax || 0;                                 // Self-employment tax

  // Part II: Other Additional Taxes
  lines["11"] = tx.additionalMedicareTax || 0;                 // Additional Medicare Tax (Form 8959, line 18)
  lines["12"] = tx.niit || 0;                                 // Net investment income tax (Form 8960, line 17)
  lines["21"] = (tx.seTax || 0) + (tx.additionalMedicareTax || 0) + (tx.niit || 0);

  return lines;
}