/**
 * Crow Tax — which losses a replacement purchase washes away.
 *
 * The matcher hands back one row per piece of a lot a sale came out of, with the basis and
 * the holding period that piece carries. This pass reads those rows and the ledger's lots
 * and answers the loss rows: a purchase of the same asset inside 30 days either side of the
 * sale is a replacement share, and the loss it replaces is disallowed — as a positive W
 * adjustment on the row — and taken onto the replacement's own basis (unless the
 * replacement sits in a retirement account, where the loss is disallowed and the account
 * gets nothing: the household's basis is gone either way). Each replacement unit is used
 * once in a run, so two losses close together share one repurchase instead of each
 * counting it whole, and a replacement that is itself sold at a loss later in the run is
 * first given the basis and the tacked days the earlier loss handed it.
 *
 * Only plain ledger records and rows are read, and nothing is written back: the rows that
 * come in are copied before they are changed. A row that is blocked, that carries no
 * basis, or whose broker already disallowed a loss stays exactly as it was — the pass has
 * no figure to disallow on a number nobody recorded, and a broker's own W is the broker's.
 * A loss whose asset class nothing records — neither the row nor the lot it sold from — is
 * not washed either: whether the rule reaches those units cannot be settled, so the row
 * asks for review and keeps its loss. A broker row that carries a W and still shows a loss
 * is looked at once more: a purchase of the same asset in another account could disallow
 * more of it, so the row names those purchases for review instead of washing anything
 * itself.
 *
 * The units a replacement share offers are the units the lot still holds: units the
 * household's own sales sold on or before the loss sale are gone — this run's rows and the
 * sales made in an account nobody is taxed on, which make no row of their own — the pieces
 * another row of the same sale came out of are the sale's own rather than shares bought
 * back, and units a stored link already took onto the lot are spent. A broker's row only
 * leaves its own account alone when the broker reported the basis of the loss it left
 * standing.
 *
 * Two rows ask for review instead of settling a figure they have nowhere to put: a broker's
 * row that names no lot, in an account where a lot of the same asset carries basis a wash
 * sale put on it, and a row a wash sale tacked days onto whose acquisition date neither the
 * row nor its lot records. Both keep every figure they brought in.
 *
 * A loss sold late in the year has a replacement window that closes in the next one: no
 * ledger can say what was bought after it was read, so the row says to check before
 * filing. When the next year's purchase does turn up and the year is worked out again, the
 * loss is washed and the row says the later-year purchase was applied instead.
 */

import {
  addDays,
  cleanUnits,
  daysBetween,
  HOLDING_PERIOD_DATE_UNKNOWN_REASON,
  isLongTerm,
  round2,
} from "./match.js";
import { INFORMATIONAL_REASONS, isInformationalReason } from "../informational-notes.js";

export { INFORMATIONAL_REASONS };

/** How far either side of a sale a replacement purchase reaches, both ends included. */
const REPLACEMENT_WINDOW_DAYS = 30;
/** The accounts whose replacement shares take the loss without taking a basis. */
const RETIREMENT_ACCOUNT_TYPES = new Set(["ira", "roth_ira", "employer_plan"]);
/** The adjustment code a disallowed loss is written with. */
const WASH_CODE = "W";
/** The adjustment code for basis a wash sale carried onto a lot a broker reported. */
const BASIS_ADJUSTMENT_CODE = "B";
/** The words a broker row gets when the tacked days would move it to another box. */
const HOLDING_PERIOD_BOX_REASON =
  "the holding period with the days tacked from a wash sale differs from the box the broker used: review before filing";
/** The flag a loss whose window closes in a later year raises. */
const DECEMBER_FLAG = "december_loss_january_repurchase";
/** The words a loss row gets when nothing records what kind of asset its units were. */
const UNKNOWN_ASSET_CLASS_REASON =
  "the asset class of this loss is not recorded, and no lot behind it records one either, so whether the "
  + "wash-sale rule reaches it cannot be settled: it needs review before filing";
/**
 * The words a broker row gets when it names no lot and the basis a wash sale put on a lot of
 * the same asset in the same account has nowhere to be placed.
 */
const UNPLACED_WASH_BASIS_REASON =
  "this broker row names no lot, and a lot of the same asset in this account carries basis from a wash sale: "
  + "the basis Crow applied cannot be placed on it, so it needs review before filing";

/* ------------------------------------------------------------------- shapes */

/** A number from a record, or null when it recorded none. */
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** An id as the key a map is read with, or null when the record has none. */
function idOf(value) {
  if (value === null || value === undefined) return null;
  return String(value);
}

/** Every non-stale record of one kind, as a plain list. */
function liveRecords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((record) => record && typeof record === "object" && record.stale_source !== true);
}

/**
 * One row, copied deeply enough that changing it leaves the row that came in alone: only
 * the lists and the objects inside them are rebuilt, since every other field is a scalar.
 */
function copyRow(row) {
  const copy = { ...row };
  copy.adjustments = Array.isArray(row.adjustments)
    ? row.adjustments.map((adjustment) => (adjustment && typeof adjustment === "object" ? { ...adjustment } : adjustment))
    : [];
  copy.needsReview = Array.isArray(row.needsReview) ? [...row.needsReview] : [];
  copy.notes = Array.isArray(row.notes) ? [...row.notes] : [];
  copy.checkBeforeFiling = Array.isArray(row.checkBeforeFiling) ? [...row.checkBeforeFiling] : [];
  copy.appliedWashLinks = Array.isArray(row.appliedWashLinks) ? [...row.appliedWashLinks] : [];
  return copy;
}

/* --------------------------------------------------------------------- dates */

/**
 * A calendar date the engine can count on, or null: `addDays` hands the same date back for
 * a real YYYY-MM-DD and nothing at all for "VARIOUS", a missing field or nonsense.
 */
function dayOf(value) {
  return addDays(value, 0);
}

/** The calendar year of a date, or null. */
function yearOf(value) {
  const day = dayOf(value);
  if (day === null) return null;
  return Number(day.slice(0, 4));
}

/** Whether a date falls in a later calendar year than another (false when either is unknown). */
function isLaterYear(day, than) {
  const year = yearOf(day);
  const other = yearOf(than);
  if (year === null || other === null) return false;
  return year > other;
}

/* ------------------------------------------------------------------ row reads */

function sumAdjustments(adjustments) {
  let total = 0;
  for (const adjustment of Array.isArray(adjustments) ? adjustments : []) {
    total += num(adjustment?.amount) ?? 0;
  }
  return round2(total) ?? 0;
}

/** The row's own figure again: what it brought in, less its basis, plus its adjustments. */
function recalcGainLoss(row) {
  const proceeds = num(row.proceeds);
  const basis = num(row.basis);
  if (proceeds === null || basis === null) {
    row.gainLoss = null;
    return;
  }
  row.gainLoss = round2(proceeds - basis + sumAdjustments(row.adjustments));
}

/**
 * A row that cannot be worked out before it is filed: no basis, no proceeds or no holding
 * period, so no loss to wash — or any review reason on it that is not an informational
 * note (the exact strings in INFORMATIONAL_REASONS). A reason a matcher or an importer
 * gave stays blocking by default, so a new reason holds the row until it is settled.
 */
function isBlocked(row) {
  if (num(row.basis) === null || num(row.proceeds) === null) return true;
  if (row.needsBasis === true) return true;
  if (row.term !== "short" && row.term !== "long") return true;
  const reasons = Array.isArray(row.needsReview) ? row.needsReview : [];
  return reasons.some((reason) => !isInformationalReason(reason));
}

/** Whether the row already carries a W adjustment, which is a broker's own disallowance. */
function carriesWashCode(row) {
  for (const adjustment of Array.isArray(row.adjustments) ? row.adjustments : []) {
    if (String(adjustment?.code) === WASH_CODE) return true;
  }
  return false;
}

/**
 * The asset class a loss row is judged on: the row's own when it states one, otherwise the
 * class of the lot it sold from — and null when neither records one.
 */
function assetClassOf(row, lot) {
  const stated = typeof row.assetClass === "string" ? row.assetClass.trim() : "";
  if (stated !== "") return stated;
  const onLot = typeof lot?.assetClass === "string" ? lot.assetClass.trim() : "";
  return onLot === "" ? null : onLot;
}

/**
 * Whether the units this row sold are the kind a wash sale reaches. Stock and fund units
 * are; a digital asset is only when the lot behind it is a tokenized security (a row a
 * broker reported with no lot named says so on itself). A row that names no asset class,
 * and whose lot names none either, is not settled either way, so it is not washed here.
 */
function isWashEligible(row, lot) {
  const assetClass = assetClassOf(row, lot);
  if (assetClass === null) return false;
  if (assetClass !== "digital_asset") return true;
  if (lot && lot.tokenizedSecurity === true) return true;
  if (idOf(row.lotId) === null && row.tokenizedSecurity === true) return true;
  return false;
}

/* --------------------------------------------------------------- replacement */

/** The order loss rows are handled in: the sale date, then the row id. */
function processingOrder(rows) {
  return rows
    .map((row, index) => index)
    .sort((left, right) => {
      const a = rows[left];
      const b = rows[right];
      const leftDay = dayOf(a.disposedAt) ?? "";
      const rightDay = dayOf(b.disposedAt) ?? "";
      if (leftDay !== rightDay) return leftDay < rightDay ? -1 : 1;
      const leftId = String(a.rowId ?? "");
      const rightId = String(b.rowId ?? "");
      if (leftId !== rightId) return leftId < rightId ? -1 : 1;
      return left - right;
    });
}

/**
 * Units of a lot that are still free to be a replacement: what the lot still holds, once
 * the units this run's rows sold from it and the units already spent are taken away.
 */
function unitsLeft(lot, usedUnits, soldUnits) {
  const total = num(lot.units);
  if (!(total > 0)) return 0;
  const used = (num(usedUnits.get(idOf(lot.id))) ?? 0) + (num(soldUnits) ?? 0);
  return cleanUnits(Math.max(0, total - used));
}

/**
 * Units of each lot the household's own sales sold, counted up to `asOf` (and on that day):
 * a lot that a sale had already sold out of is not holding shares for a loss to land on.
 * `rows` are this run's rows and `retirementSales` the sales an account nobody is taxed on
 * made, which make no row of their own. A sale with no date cannot be placed, so it counts
 * for nothing.
 */
function unitsSoldByLot(rows, asOf, retirementSales = []) {
  const sold = new Map();
  const add = (lotIdValue, unitsValue, dayValue) => {
    const lotId = idOf(lotIdValue);
    if (lotId === null) return;
    const day = dayOf(dayValue);
    if (day === null) return;
    if (asOf !== null && day > asOf) return;
    sold.set(lotId, cleanUnits((sold.get(lotId) ?? 0) + (num(unitsValue) ?? 0)));
  };
  for (const row of Array.isArray(rows) ? rows : []) add(row?.lotId, row?.units, row?.disposedAt);
  for (const sale of Array.isArray(retirementSales) ? retirementSales : []) {
    add(sale?.lotId, sale?.units, sale?.disposedAt);
  }
  return sold;
}

/**
 * The lots of the other rows of the same sale: the pieces one sale came out of were not
 * bought back, so they cannot replace the shares the same sale let go of.
 */
function sameSaleLotIds(rows, row) {
  const found = new Set();
  const disposition = idOf(row.dispositionId);
  if (disposition === null) return found;
  for (const other of Array.isArray(rows) ? rows : []) {
    if (other === row) continue;
    if (idOf(other.dispositionId) !== disposition) continue;
    const lotId = idOf(other.lotId);
    if (lotId !== null) found.add(lotId);
  }
  return found;
}

/**
 * The lots that could replace the units a loss row sold: the same asset, bought, acquired
 * inside the 30-day window either side of the sale, not the lot the loss row came out of,
 * not a lot another row of the same sale came out of, and still holding units nobody has
 * sold and nobody has spent. A broker's row whose basis the broker reported is only
 * checked against the household's other accounts — the broker already saw its own; a row
 * whose basis the broker did not report is worked out here in its own account too, unless
 * the caller says the broker's own account is never a replacement here.
 * Oldest first, so the earliest purchase is the one used up first.
 */
function replacementCandidates(row, lots, state, skipOwnAccount = false) {
  const disposed = dayOf(row.disposedAt);
  if (disposed === null) return [];
  const from = addDays(disposed, -REPLACEMENT_WINDOW_DAYS);
  const to = addDays(disposed, REPLACEMENT_WINDOW_DAYS);
  if (from === null || to === null) return [];

  const asset = idOf(row.asset);
  if (asset === null) return [];
  const ownLotId = idOf(row.lotId);
  const ownAccountId = idOf(row.accountId);
  const brokerCovered = skipOwnAccount === true || (row.brokerReported === true && row.basisReported === true);
  const soldByLot = unitsSoldByLot(state.rows, disposed, state.retirementSales);
  const sameSale = sameSaleLotIds(state.rows, row);

  const found = [];
  for (const lot of lots) {
    if (idOf(lot.asset) !== asset) continue;
    // A purchase made for the purpose: a gift, a reward or a transfer in is not one.
    if ((lot.acquisitionType ?? "buy") !== "buy") continue;
    const acquired = dayOf(lot.acquiredAt);
    if (acquired === null || acquired < from || acquired > to) continue;
    const lotId = idOf(lot.id);
    if (lotId === null) continue;
    if (ownLotId !== null && lotId === ownLotId) continue;
    if (sameSale.has(lotId)) continue;
    if (brokerCovered && idOf(lot.accountId) === ownAccountId) continue;
    const remaining = unitsLeft(lot, state.usedUnits, soldByLot.get(lotId) ?? 0);
    if (!(remaining > 0)) continue;
    found.push({ lot, lotId, acquired, remaining });
  }

  found.sort((a, b) => {
    if (a.acquired !== b.acquired) return a.acquired < b.acquired ? -1 : 1;
    if (a.lotId === b.lotId) return 0;
    return a.lotId < b.lotId ? -1 : 1;
  });
  return found;
}

/** Whether a replacement lot sits in a retirement account (an account nobody knows is taxable). */
function inRetirementAccount(lot, accountById) {
  const account = accountById.get(idOf(lot.accountId) ?? "") ?? null;
  return RETIREMENT_ACCOUNT_TYPES.has(account?.accountType);
}

/* ------------------------------------------------------------- carried basises */

/** Record one applied link against the lot that took it, so its own sale can carry it. */
function poolTranche(tranchesByLot, lotId, tranche) {
  if (!tranchesByLot.has(lotId)) tranchesByLot.set(lotId, []);
  tranchesByLot.get(lotId).push({ ...tranche, used: 0 });
}

/**
 * Give a row whatever basis and tacked days earlier losses of this run handed the lot it
 * sold from, before its own gain or loss is read. A link the row already carries (the
 * matcher took it off the stored ledger links) is not taken a second time — its key is
 * already in `appliedWashLinks`. Units are consumed oldest tranche first, so a later sale
 * of the same lot cannot spend a replacement's basis twice; a row that draws on more than
 * one tranche takes the longest tack among them for its holding period. The days are read
 * against the row's own acquisition date, or the date the lot it sold from was acquired on
 * when the row records none; with no date anywhere the row asks for review.
 */
function carryTranches(row, tranchesByLot, lotById) {
  const lotId = idOf(row.lotId);
  if (lotId === null) return;
  const carried = tranchesByLot.get(lotId);
  if (!Array.isArray(carried) || carried.length === 0) return;

  let left = num(row.units);
  if (!(left > 0)) return;

  const known = new Set(row.appliedWashLinks);
  let extraBasis = 0;
  let tackedDays = 0;
  const applied = [];
  for (const tranche of carried) {
    if (!(left > 0)) break;
    if (known.has(tranche.key)) continue;
    const available = cleanUnits(tranche.units - tranche.used);
    if (!(available > 0)) continue;
    const take = cleanUnits(Math.min(available, left));
    if (!(take > 0)) continue;
    const share = tranche.units > 0 ? take / tranche.units : 0;
    extraBasis = round2(extraBasis + tranche.addedBasis * share) ?? extraBasis;
    if (tranche.tackedDays > tackedDays) tackedDays = tranche.tackedDays;
    tranche.used = cleanUnits(tranche.used + take);
    left = cleanUnits(left - take);
    known.add(tranche.key);
    applied.push(tranche.key);
  }
  if (applied.length === 0) return;

  const basis = num(row.basis);
  if (basis === null) return;
  // A broker's own figures stay the broker's: the basis a wash sale took onto the lot is
  // a code B adjustment of its own rather than a change to the basis the broker reported.
  const brokerOwnFigures = row.brokerReported === true;
  if (brokerOwnFigures) {
    if (extraBasis > 0) {
      row.adjustments = [...row.adjustments, { code: BASIS_ADJUSTMENT_CODE, amount: round2(-extraBasis) }];
    }
  } else {
    row.basis = round2(basis + extraBasis) ?? basis;
  }

  if (tackedDays > 0) {
    const lot = lotById.get(lotId) ?? null;
    const acquired = dayOf(row.acquiredAt) ?? dayOf(lot?.acquiredAt);
    if (acquired === null) {
      // Neither the row nor its lot records a date: which box the tacked days put the row
      // in cannot be settled, so the row says so instead of taking one.
      if (!row.needsReview.includes(HOLDING_PERIOD_DATE_UNKNOWN_REASON)) {
        row.needsReview = [...row.needsReview, HOLDING_PERIOD_DATE_UNKNOWN_REASON];
      }
    } else {
      const effective = addDays(acquired, -tackedDays);
      if (effective !== null) {
        const long = isLongTerm(effective, row.disposedAt);
        const tackedTerm = long === null ? null : (long ? "long" : "short");
        if (brokerOwnFigures) {
          // The box is the broker's: the row says the tacked days disagree with it rather
          // than moving the row to the other box by itself.
          const reportedTerm = row.term === "short" || row.term === "long" ? row.term : null;
          if (tackedTerm !== null && reportedTerm !== null && tackedTerm !== reportedTerm) {
            if (!row.needsReview.includes(HOLDING_PERIOD_BOX_REASON)) {
              row.needsReview = [...row.needsReview, HOLDING_PERIOD_BOX_REASON];
            }
          }
        } else {
          row.acquiredAt = effective;
          if (tackedTerm !== null) row.term = tackedTerm;
        }
      }
    }
  }

  row.appliedWashLinks = [...row.appliedWashLinks, ...applied];
  recalcGainLoss(row);
}

/* ------------------------------------------------ basis with nowhere to land */

/**
 * The lots of one asset in one account that carry basis a wash sale put on them: the
 * tranches earlier losses of this run took onto them, and the links the ledger stored.
 */
function washBasisLots(row, context) {
  const asset = idOf(row.asset);
  const accountId = idOf(row.accountId);
  if (asset === null || accountId === null) return [];
  const holdsIt = (lotId) => {
    const lot = context.lotById.get(lotId) ?? null;
    if (lot === null) return false;
    return idOf(lot.asset) === asset && idOf(lot.accountId) === accountId;
  };
  const found = new Set();
  for (const [lotId, tranches] of context.tranchesByLot) {
    const addsBasis = (tranches ?? []).some((tranche) => (num(tranche?.addedBasis) ?? 0) > 0);
    if (!addsBasis) continue;
    if (holdsIt(lotId)) found.add(lotId);
  }
  for (const link of context.washLinks) {
    if (!((num(link?.basisAdjustment) ?? 0) > 0)) continue;
    const lotId = idOf(link?.replacementLotId);
    if (lotId === null) continue;
    if (holdsIt(lotId)) found.add(lotId);
  }
  return [...found];
}

/**
 * A broker's row that names no lot, in an account where a lot of the same asset carries
 * basis a wash sale put on it: the basis cannot be put on a row nobody tied to a lot, so
 * the row asks for review instead of the figure going missing.
 */
function noteUnplacedWashBasis(row, context) {
  if (row.brokerReported !== true) return;
  if (idOf(row.lotId) !== null) return;
  if (row.needsReview.includes(UNPLACED_WASH_BASIS_REASON)) return;
  if (washBasisLots(row, context).length === 0) return;
  row.needsReview = [...row.needsReview, UNPLACED_WASH_BASIS_REASON];
}

/* ------------------------------------------------------ a broker's partial wash */

/**
 * A broker row that already carries the broker's own W and still shows a loss: the broker
 * disallowed only part of it, and a purchase of the same asset the broker could not see —
 * in another account of the household, retirement or taxable — could disallow more. The
 * pass does not wash it by itself; it names the purchases for somebody to look at, and
 * leaves the row exactly as it was when there are none.
 */
function noteBrokerPartialWash(row, context) {
  const gainLoss = num(row.gainLoss);
  if (gainLoss === null || !(gainLoss < 0)) return;

  const lotId = idOf(row.lotId);
  const lot = lotId === null ? null : (context.lotById.get(lotId) ?? null);
  if (!isWashEligible(row, lot)) return;

  const candidates = replacementCandidates(
    row,
    context.lots,
    { rows: context.rows, usedUnits: context.usedUnits, retirementSales: context.retirementSales },
    true,
  );
  if (candidates.length === 0) return;

  const asset = row.asset === null || row.asset === undefined ? "the same asset" : String(row.asset);
  const where = candidates.map((candidate) => {
    const account = idOf(candidate.lot.accountId) ?? "an account with no id";
    return `lot ${candidate.lotId} in account ${account}`;
  });
  const text = `the broker disallowed only part of this loss: a purchase of ${asset} in another `
    + `account inside the 30 days around the sale (${where.join(", ")}) could disallow more of it, `
    + "so this row needs review before filing";
  row.needsReview = [...row.needsReview, text];
}

/* ------------------------------------------------------------------- washing */

/**
 * Disallow the loss a row states, against the replacement units inside its window, and
 * hand the disallowed loss to the lots that replaced it. The row's own units decide each
 * replacement's share: a 40-unit repurchase of a 100-unit loss takes 40% of it, and the
 * row keeps the rest of its loss.
 */
function washLossRow(row, lots, state) {
  const units = num(row.units);
  const loss = Math.abs(num(row.gainLoss) ?? 0);
  if (!(units > 0) || !(loss > 0)) return;

  const candidates = replacementCandidates(row, lots, state);
  if (candidates.length === 0) return;

  const heldDays = daysBetween(row.acquiredAt, row.disposedAt);
  const tackedDays = heldDays !== null && heldDays > 0 ? heldDays : 0;
  const taxYear = state.askedYear ?? yearOf(row.disposedAt);

  let left = units;
  let added = 0;
  for (const candidate of candidates) {
    if (!(left > 0)) break;
    const take = cleanUnits(Math.min(candidate.remaining, left));
    if (!(take > 0)) continue;
    const disallowed = round2(loss * take / units);
    if (!(disallowed > 0)) break;

    const retirement = inRetirementAccount(candidate.lot, state.accountById);
    const link = {
      lossDispositionId: row.dispositionId ?? null,
      replacementLotId: candidate.lot.id ?? null,
      disallowedAmount: disallowed,
      // A retirement account's shares take no basis out of the loss and no holding period
      // with it: the disallowance stands and nothing follows the units.
      basisAdjustment: retirement ? 0 : disallowed,
      units: take,
      tackedDays: retirement ? 0 : tackedDays,
      replacementInRetirement: retirement,
      taxYear,
      crossYear: isLaterYear(candidate.lot.acquiredAt, row.disposedAt),
      key: `${idOf(row.dispositionId) ?? ""}:${candidate.lotId}`,
    };

    state.links.push(link);
    state.rowLinks.push(link);
    state.usedUnits.set(candidate.lotId, cleanUnits((state.usedUnits.get(candidate.lotId) ?? 0) + take));
    if (link.crossYear) state.crossYearAcquiredAt = dayOf(candidate.lot.acquiredAt) ?? state.crossYearAcquiredAt;
    poolTranche(state.tranchesByLot, candidate.lotId, {
      units: take,
      addedBasis: link.basisAdjustment,
      tackedDays: link.tackedDays,
      key: link.key,
    });

    left = cleanUnits(left - take);
    added = round2(added + disallowed) ?? added;
  }

  if (!(added > 0)) return;
  row.adjustments = [...row.adjustments, { code: WASH_CODE, amount: added }];
  recalcGainLoss(row);
}

/* ------------------------------------------------------------------ december */

/**
 * A loss sold late enough in the year that its replacement window closes in the next one.
 * The ledger read today cannot know what will be bought by then, so the row says to check
 * before filing — unless the next year's purchase was the one that washed it, in which case
 * the row says that purchase was applied and nothing is left open.
 */
function noteDecemberWindow(row, state) {
  const disposed = dayOf(row.disposedAt);
  if (disposed === null) return;
  const windowEnd = addDays(disposed, REPLACEMENT_WINDOW_DAYS);
  if (windowEnd === null) return;
  const saleYear = yearOf(disposed);
  const windowYear = yearOf(windowEnd);
  if (saleYear === null || windowYear === null || windowYear <= saleYear) return;

  const asset = row.asset === null || row.asset === undefined ? "the same asset" : String(row.asset);
  const applied = state.rowLinks.some((link) => link.crossYear === true);

  let text;
  if (applied) {
    // The purchase that would have made it a wash sale is the one that was applied.
    const when = state.crossYearAcquiredAt === null ? "a later year" : state.crossYearAcquiredAt;
    text = `A purchase of ${asset} in a later year (${when}) fell inside the window that ends ${windowEnd}, and it was applied to this loss, so nothing is left open to check before filing.`;
  } else {
    text = `The 30 days after this sale run to ${windowEnd}, in a later year: a purchase of ${asset} by that date would make the loss a wash sale, and filing before that date cannot rule it out.`;
  }

  row.checkBeforeFiling = [...row.checkBeforeFiling, text];
  // The same words the row carries, so the list of what to look at before filing reads
  // the same wherever it is shown.
  state.flags.push({
    type: DECEMBER_FLAG,
    rowId: row.rowId ?? null,
    windowEnd,
    message: text,
  });
}

/* ------------------------------------------------------------- saved links */

/**
 * The replacement units stored links have already taken, by lot id, so the run does not
 * spend them again: a link that names no units took the whole lot. A link whose loss is
 * one of this run's own dispositions is left out — the run is about to make that same link
 * again for that row, and counting it first would block the row it belongs to.
 */
function savedUnitsByLot(data, rows, lotById) {
  const used = new Map();
  const inRun = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const disposition = idOf(row.dispositionId);
    if (disposition !== null) inRun.add(disposition);
  }

  for (const link of liveRecords(data.washLinks)) {
    const replacementLotId = idOf(link.replacementLotId);
    if (replacementLotId === null) continue;
    const loss = idOf(link.lossDispositionId);
    if (loss !== null && inRun.has(loss)) continue;
    const lotUnits = num(lotById.get(replacementLotId)?.units) ?? 0;
    const asked = num(link.units);
    let take = asked === null ? lotUnits : Math.max(0, asked);
    if (lotUnits > 0 && take > lotUnits) take = lotUnits;
    if (!(take > 0)) continue;
    used.set(replacementLotId, cleanUnits((used.get(replacementLotId) ?? 0) + take));
  }
  return used;
}

/* -------------------------------------------------------------------- entry */

/**
 * The wash-sale pass over one year's matched rows: `{ rows, links, flags }`.
 *
 * `rows` are the matcher's rows with each loss inside a replacement window disallowed
 * (copies — the rows handed in are left as they were), `links` one record per disallowed
 * loss taken onto a replacement lot, and `flags` the losses whose window is still open into
 * the next year. Every replacement unit is used once across the call, so the losses are
 * read in sale-date order, then by row id. The sales the matcher kept off the list, in the
 * accounts nobody is taxed on, are read from `rows.retirementSales`: their units were sold
 * out of their lots too.
 */
export function applyWashSales(rows, ledger, options = {}) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object") : [];
  // The sales an account nobody is taxed on made travel beside the rows, off the list
  // itself: those units were still sold out of the lots, so they count as sold here.
  const retirementSales = Array.isArray(rows) && Array.isArray(rows.retirementSales)
    ? rows.retirementSales
    : [];
  const data = ledger && typeof ledger === "object" ? ledger : {};
  const askedYear = num(options?.year);

  const lots = liveRecords(data.lots);
  const accountById = new Map();
  for (const account of liveRecords(data.accounts)) {
    const id = idOf(account.id);
    if (id !== null && !accountById.has(id)) accountById.set(id, account);
  }
  const lotById = new Map();
  for (const lot of lots) {
    const id = idOf(lot.id);
    if (id !== null && !lotById.has(id)) lotById.set(id, lot);
  }

  const out = list.map(copyRow);
  const links = [];
  const flags = [];
  // What stored links already took onto a replacement lot is spent before the run starts.
  const usedUnits = savedUnitsByLot(data, out, lotById);
  const tranchesByLot = new Map();
  const basisContext = { lotById, tranchesByLot, washLinks: liveRecords(data.washLinks) };

  for (const index of processingOrder(out)) {
    const row = out[index];
    // A broker's row that names no lot, where a lot of the same asset in the same account
    // carries basis a wash sale put on it, has nowhere to put that basis: the row asks for
    // review and is left otherwise as it came in.
    noteUnplacedWashBasis(row, basisContext);
    // A row that cannot be worked out is left alone: no figure to disallow, no link, no flag.
    if (isBlocked(row)) continue;
    // A broker's own disallowance is not made twice — but a loss it only partly disallowed
    // is worth naming the purchases in the household's other accounts for.
    if (carriesWashCode(row)) {
      if (row.brokerReported === true) {
        noteBrokerPartialWash(row, { lots, lotById, rows: out, usedUnits, retirementSales });
      }
      continue;
    }

    // What earlier losses of this run handed the lot this row sold from, before the row is
    // judged a gain or a loss.
    carryTranches(row, tranchesByLot, lotById);

    const gainLoss = num(row.gainLoss);
    if (gainLoss === null || !(gainLoss < 0)) continue;

    const lotId = idOf(row.lotId);
    const lot = lotId === null ? null : (lotById.get(lotId) ?? null);
    // Nothing says what kind of asset the loss is, so whether the rule reaches it cannot be
    // settled: the row asks for review and keeps its loss as it stands.
    if (assetClassOf(row, lot) === null) {
      row.needsReview = [...row.needsReview, UNKNOWN_ASSET_CLASS_REASON];
      continue;
    }
    if (!isWashEligible(row, lot)) continue;

    const state = {
      askedYear,
      accountById,
      rows: out,
      retirementSales,
      links,
      flags,
      usedUnits,
      tranchesByLot,
      rowLinks: [],
      crossYearAcquiredAt: null,
    };
    washLossRow(row, lots, state);
    noteDecemberWindow(row, state);
  }

  return { rows: out, links, flags };
}