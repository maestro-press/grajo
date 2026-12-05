/**
 * Schedule D — Capital Gains and Losses
 *
 * The line arithmetic lives in the calculator (result.scheduleD); this mapper
 * only places the values on the form.
 *
 * When the year's figures came off the household's ledger, the Form 8949 boxes were
 * already added up into Schedule D lines 1a, 1b, 2, 3, 8a, 8b, 9 and 10
 * (`result.scheduleD.ledgerLines`) and those lines are placed instead of the return's own
 * capital-gain entries. Without a ledger the return's own transaction list is placed on
 * lines 1a and 8a, as before.
 *
 * The summary lines follow from the nets the calculator worked out: 17 asks whether both
 * line 15 and line 16 are gains, 18 and 19 are the 28% rate gain and unrecaptured section
 * 1250 worksheets (both zero, because an amount on either is refused as not supported
 * before a return is worked out), 20 says whether the qualified dividends and capital gain
 * tax worksheet applies, and 22 answers the qualified-dividend question when line 17 is no.
 */

/** The lines the ledger's Form 8949 boxes are added up into. */
const LEDGER_LINES = Object.freeze(["1a", "1b", "2", "3", "8a", "8b", "9", "10"]);

export function mapScheduleD(result, taxReturn) {
  const lines = {};
  const sd = result.scheduleD ?? {};
  const income = result.income ?? {};
  const ledgerLines = sd.ledgerLines ?? null;

  if (ledgerLines) {
    // Part I and Part II, box by box, as the ledger added them up.
    for (const line of LEDGER_LINES) {
      const figures = ledgerLines[line] ?? {};
      lines[`${line}_proceeds`] = figures.d ?? 0;
      lines[`${line}_cost`] = figures.e ?? 0;
      lines[`${line}_adjustment`] = figures.g ?? 0;
      lines[`${line}_gain`] = figures.h ?? 0;
    }
  } else {
    const transactions = taxReturn?.capitalGains ?? [];

    // Part I: Short-Term Capital Gains and Losses
    // Individual transactions go on Form 8949; only their totals flow here.
    const shortTermTxns = transactions.filter(t => !t.isLongTerm);
    lines["1a_proceeds"] = shortTermTxns.reduce((s, t) => s + t.proceeds, 0);
    lines["1a_cost"] = shortTermTxns.reduce((s, t) => s + t.costBasis, 0);
    lines["1a_gain"] = shortTermTxns.reduce((s, t) => s + (t.proceeds - t.costBasis), 0);

    // Part II: Long-Term Capital Gains and Losses
    const longTermTxns = transactions.filter(t => t.isLongTerm);
    lines["8a_proceeds"] = longTermTxns.reduce((s, t) => s + t.proceeds, 0);
    lines["8a_cost"] = longTermTxns.reduce((s, t) => s + t.costBasis, 0);
    lines["8a_gain"] = longTermTxns.reduce((s, t) => s + (t.proceeds - t.costBasis), 0);
  }

  lines["6"] = sd.line6 ?? 0;                      // Short-term capital loss carryover (in parentheses)
  lines["7"] = sd.line7 ?? 0;                      // Net short-term capital gain or loss

  lines["13"] = sd.line13 ?? 0;                    // Capital gain distributions (1099-DIV box 2a)
  lines["14"] = sd.line14 ?? 0;                    // Long-term capital loss carryover (in parentheses)
  lines["15"] = sd.line15 ?? 0;                    // Net long-term capital gain or loss

  // Part III: Summary
  lines["16"] = sd.line16 ?? 0;                    // Line 7 + line 15
  lines["21"] = sd.line21 ?? 0;                    // Loss allowed this year → 1040 line 7

  // Both lines 15 and 16 are gains: neither is a loss, so nothing is limited or carried over.
  const bothGains = (sd.line15 ?? 0) > 0 && (sd.line16 ?? 0) > 0;
  lines["17"] = bothGains ? "Yes" : "No";          // Are lines 15 and 16 both gains?
  lines["18"] = 0;                                 // 28% rate gain worksheet (refused when nonzero)
  lines["19"] = 0;                                 // Unrecaptured section 1250 worksheet (refused when nonzero)
  // With neither worksheet amount on the return, the qualified dividends and capital gain
  // tax worksheet is the one that applies.
  lines["20"] = bothGains && lines["18"] === 0 && lines["19"] === 0 ? "Yes" : "";
  // Line 22 is asked only when line 17 is no: are there qualified dividends on 1040 line 3a?
  lines["22"] = bothGains ? "" : ((income.qualifiedDividends ?? 0) > 0 ? "Yes" : "No");

  return lines;
}