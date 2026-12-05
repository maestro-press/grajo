/**
 * Schedule 1-A — Additional Deductions
 *
 * The four parts (tips, overtime premium, car-loan interest, senior) are all
 * taken after AGI, so the form reports MAGI plus the parts and their total.
 *
 * There is no fillable PDF map for this form yet: the lines are copied onto the
 * official form by hand, so every mapping carries `_fillByHand`. TY2025 reports
 * the printed line numbers; the other years keep the descriptive keys.
 */

export function mapSchedule1A(result, taxReturn) {
  const s = result.schedule1A || {};
  const tips = s.tips?.amount ?? 0;
  const overtime = s.overtime?.amount ?? 0;
  const carLoan = s.carLoan?.amount ?? 0;
  const senior = s.senior?.amount ?? 0;
  const total = s.total ?? 0;
  const magi = s.magi ?? 0;
  const taxYear = Number(taxReturn?.taxYear ?? result?.taxYear);

  if (taxYear === 2025) {
    const vin = typeof taxReturn?.schedule1A?.carLoan?.vin === "string"
      ? taxReturn.schedule1A.carLoan.vin.trim()
      : "";
    return {
      "13": tips,
      "21": overtime,
      "30": carLoan,
      "37": senior,
      "38": total,
      vin,
      _magi: magi,
      _fillByHand: true,
    };
  }

  return {
    tips,
    overtime,
    car_loan: carLoan,
    senior,
    total,
    _magi: magi,
    _fillByHand: true,
  };
}