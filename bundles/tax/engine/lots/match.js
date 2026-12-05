/**
 * Crow Tax — which lots a sale came out of.
 *
 * A sale of an asset is one line on the household's side but one row per piece of a lot it
 * came out of: the holding period is read off the trade dates, a lot's own fees are part of
 * its basis, a sale's fees are kept out of the proceeds as an adjustment, and a lot that
 * cannot be named leaves a row with no basis at all instead of a zero nobody chose.
 *
 * A broker's form is the exception on fees: its proceeds figure already has the sale's fees
 * taken out, so the fees are no adjustment of their own there. A record that carries
 * `proceedsAre: "gross"` says its proceeds still include them, and then the fees are the
 * code E adjustment they are on an unreported sale; `proceedsAre: "net"`, or no answer at
 * all, leaves the fees where the broker put them and adds no adjustment.
 *
 * The engine reads only plain ledger records (`{accounts, lots, dispositions, transfers,
 * washLinks, incomeItems, carryovers}`), never a database, and touches nothing outside its
 * arguments. It walks every event of the years up to and including the one asked for, in
 * date order — transfers before dispositions on the same day, then by id — so a sale in an
 * earlier year, or a transfer between the household's own accounts, has already taken or
 * moved the units a later sale can reach. Only the rows disposed of in the year asked for
 * come back, in the order the form wants them: by sale date, then by row id, and a sale in
 * an account nobody is taxed on (an IRA, a Roth, an employer plan) takes its units out of
 * the inventory without making a row of its own — those sales come back beside the rows,
 * off the list itself, so what they took out of a lot still counts as sold.
 *
 * Inventory is kept in "pieces": units of one lot in one account, with the per-unit basis
 * they carry, the acquisition date they hold, and any wash-sale adjustment stored on them.
 * A stored wash-sale link (a disallowed loss already taken onto a replacement lot) becomes
 * a tranche of units with the extra basis and the tacked days, and the rest of the lot
 * stays plain. A broker's own row keeps the broker's basis and proceeds: the basis such a
 * link carried onto its lot is a code B adjustment of its own, and the tacked days raise a
 * note when they would put the row in the other box, never a moved box. The date those
 * tacked days are read against is the row's own acquisition date, or the date the lot it
 * names was acquired on when the row's own column carries none ("VARIOUS", or nothing at
 * all); a row with no date anywhere asks for review rather than guessing a box.
 *
 * Nothing here throws on bad data: a figure nobody recorded stays missing, and the plain
 * words saying so land in `needsReview`.
 */

const DAY_MS = 86_400_000;
const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The orders a lot can be taken in. */
const STANDING_ORDERS = new Set(["fifo", "lifo", "hifo"]);
/** The forms a broker reports a row on. */
const BROKER_FORMS = new Set(["1099-B", "1099-DA"]);
/** The boxes that say short-term, long-term, and that the basis was reported. */
const SHORT_TERM_BOXES = new Set(["A", "B", "C", "G", "H", "I"]);
const LONG_TERM_BOXES = new Set(["D", "E", "F", "J", "K", "L"]);
const BASIS_REPORTED_BOXES = new Set(["A", "D", "G", "J"]);
/** The accounts nobody is taxed on: a sale there makes no line on the form. */
const RETIREMENT_ACCOUNT_TYPES = new Set(["ira", "roth_ira", "employer_plan"]);
/** The adjustment code for basis a wash sale carried onto a lot a broker reported. */
const BASIS_ADJUSTMENT_CODE = "B";
/** The words a broker row gets when the tacked days would move it to another box. */
const HOLDING_PERIOD_TACK_REASON =
  "the holding period with the days tacked from a wash sale differs from the box the broker used: review before filing";
/**
 * The words a row gets when a wash sale tacked days onto it and no acquisition date can be
 * read anywhere — neither on the row nor on the lot behind it — so the box cannot be
 * settled instead of guessed.
 */
export const HOLDING_PERIOD_DATE_UNKNOWN_REASON =
  "the acquisition date this row's holding period is read from is not known, and a wash sale tacked days "
  + "onto the lot, so the holding period cannot be settled: it needs review before filing";
/**
 * The words a gift row gets when the donor's acquisition date is not recorded and the gift
 * date alone does not settle the holding period: an earlier date from the donor could make
 * the row long, so nobody can say which term it is.
 */
const GIFT_DONOR_DATE_REASON =
  "the donor's acquisition date is not known, and the gift date on its own does not settle the holding period: "
  + "the donor's acquisition date is needed before filing";

/* ------------------------------------------------------------------- numbers */

/** A number from a record, or null when it recorded none. */
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Money to cents, and never a negative zero. */
export function round2(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** The size of the floating-point crumbs that arithmetic on units leaves behind. */
const UNIT_CRUMB = 1e-12;

/**
 * A quantity of units without floating-point crumbs: a hair under a trillionth is nothing,
 * and anything larger keeps twelve decimal places. Units are never cut to cents — an
 * eighth decimal place of a coin is a real amount, and so is a fraction of a share.
 */
export function cleanUnits(value) {
  const units = num(value);
  if (units === null) return 0;
  if (Math.abs(units) < UNIT_CRUMB) return 0;
  return Math.round(units * 1e12) / 1e12;
}

/** Units written the way a person reads them, without floating-point noise or lost digits. */
function unitsText(units) {
  const value = num(units);
  if (value === null) return "0";
  return String(cleanUnits(value));
}

function sumAmounts(adjustments) {
  let total = 0;
  for (const adjustment of adjustments ?? []) total += num(adjustment?.amount) ?? 0;
  return round2(total) ?? 0;
}

function copyAdjustments(adjustments) {
  if (!Array.isArray(adjustments)) return [];
  return adjustments
    .filter((adjustment) => adjustment && typeof adjustment === "object")
    .map((adjustment) => ({ ...adjustment }));
}

/* --------------------------------------------------------------------- dates */

/** A real calendar date written as YYYY-MM-DD, or null. */
function isoDay(value) {
  if (typeof value !== "string") return null;
  const match = DATE_SHAPE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return value;
}

/** The UTC midnight of a calendar date, in milliseconds, or null. */
function dayStamp(value) {
  const day = isoDay(value);
  if (day === null) return null;
  return Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
}

/** The calendar date `n` days after `isoDate` (before it, for a negative `n`). */
export function addDays(isoDate, n) {
  const start = dayStamp(isoDate);
  const days = num(n);
  if (start === null || days === null) return null;
  return new Date(start + Math.trunc(days) * DAY_MS).toISOString().slice(0, 10);
}

/** How many days lie between two calendar dates (b - a). */
export function daysBetween(isoA, isoB) {
  const a = dayStamp(isoA);
  const b = dayStamp(isoB);
  if (a === null || b === null) return null;
  return Math.round((b - a) / DAY_MS);
}

/**
 * Whether units acquired on the (effective) acquisition date were held long enough when
 * they were disposed of: long-term only when the sale is later than the same month-day one
 * year after the acquisition — acquired 2025-01-10, sold 2026-01-10 is still short.
 *
 * Rev. Rul. 66-7 counting: the year runs from a date to the day before its anniversary, so
 * the anniversary itself is still short. An acquisition on 29 February has no anniversary
 * in a year that lacks 29 February, and its mark is 28 February: acquired 2024-02-29, sold
 * 2025-02-28 is still short, and 2025-03-01 is long.
 * `null` when either date is not a real date.
 */
export function isLongTerm(effectiveAcquiredIso, disposedIso) {
  const acquired = dayStamp(effectiveAcquiredIso);
  const disposed = dayStamp(disposedIso);
  if (acquired === null || disposed === null) return null;
  const when = new Date(acquired);
  const year = when.getUTCFullYear() + 1;
  const month = when.getUTCMonth();
  const day = when.getUTCDate();
  // The last day the anniversary month has that year: 28 for a 29 February mark.
  const monthEnd = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const anniversary = Date.UTC(year, month, Math.min(day, monthEnd));
  return disposed > anniversary;
}

function yearOf(day) {
  const value = isoDay(day);
  if (value === null) return null;
  return Number(value.slice(0, 4));
}

/* ----------------------------------------------------------------- inventory */

function invKey(accountId, asset) {
  const account = accountId === null || accountId === undefined ? "" : String(accountId);
  const held = asset === null || asset === undefined ? "" : String(asset);
  return `${account}\u0000${held}`;
}

function addPiece(state, piece) {
  piece.seq = state.seq + 1;
  state.seq = piece.seq;
  const key = invKey(piece.accountId, piece.asset);
  if (!state.inv.has(key)) state.inv.set(key, []);
  state.inv.get(key).push(piece);
  return piece;
}

function poolOf(state, accountId, asset) {
  return state.inv.get(invKey(accountId, asset)) ?? [];
}

/** The key one stored wash-sale link is known by: the loss row and the lot it replaced. */
function washKey(link) {
  const loss = link?.lossDispositionId === null || link?.lossDispositionId === undefined
    ? ""
    : String(link.lossDispositionId);
  const replacement = link?.replacementLotId === null || link?.replacementLotId === undefined
    ? ""
    : String(link.replacementLotId);
  return `${loss}:${replacement}`;
}

/**
 * The pieces one lot starts as: a tranche for each wash-sale link stored against it (the
 * link's units, or the whole lot when it names none) carrying the extra basis and the
 * tacked days, then what is left of the lot as a plain piece.
 */
function piecesForLot(lot, links) {
  const units = num(lot.units);
  if (!(units > 0)) return [];
  const cost = num(lot.cost);
  const fees = num(lot.fees) ?? 0;
  const perUnitBasis = cost === null ? null : (cost + fees) / units;
  const base = {
    lotId: lot.id ?? null,
    accountId: lot.accountId ?? null,
    asset: lot.asset ?? null,
    acquiredAt: isoDay(lot.acquiredAt),
    lot,
    kind: typeof lot.acquisitionType === "string" ? lot.acquisitionType : "buy",
    perUnitBasis,
  };

  const pieces = [];
  let used = 0;
  for (const link of links ?? []) {
    const left = cleanUnits(units - used);
    if (!(left > 0)) break;
    const asked = num(link?.units);
    const take = asked === null ? left : cleanUnits(Math.min(asked, left));
    if (!(take > 0)) continue;
    const added = num(link?.basisAdjustment) ?? 0;
    const tacked = num(link?.tackedDays) ?? 0;
    pieces.push({
      ...base,
      units: take,
      extraPerUnit: added / take,
      tackedDays: tacked > 0 ? tacked : 0,
      appliedWashLinks: [washKey(link)],
    });
    used = cleanUnits(used + take);
  }
  const left = cleanUnits(units - used);
  if (left > 0) {
    pieces.push({
      ...base,
      units: left,
      extraPerUnit: 0,
      tackedDays: 0,
      appliedWashLinks: [],
    });
  }
  return pieces;
}

/** Every non-stale record of one kind, as a plain list. */
function liveRecords(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((record) => record && typeof record === "object" && record.stale_source !== true);
}

function createState(lots, washLinks, accounts) {
  const state = { inv: new Map(), accounts: new Map(), seq: 0 };
  for (const account of accounts) {
    if (account.id === null || account.id === undefined) continue;
    state.accounts.set(String(account.id), account);
  }
  const linksByLot = new Map();
  for (const link of washLinks) {
    if (link.replacementLotId === null || link.replacementLotId === undefined) continue;
    const key = String(link.replacementLotId);
    if (!linksByLot.has(key)) linksByLot.set(key, []);
    linksByLot.get(key).push(link);
  }
  for (const lot of lots) {
    if (lot.id === null || lot.id === undefined) continue;
    for (const piece of piecesForLot(lot, linksByLot.get(String(lot.id)) ?? [])) addPiece(state, piece);
  }
  return state;
}

/* ------------------------------------------------------------------ ordering */

function perUnitValue(piece) {
  if (piece.perUnitBasis === null || piece.perUnitBasis === undefined) return -Infinity;
  return piece.perUnitBasis + (num(piece.extraPerUnit) ?? 0);
}

function compareAcquiredAsc(a, b) {
  const left = a.acquiredAt ?? null;
  const right = b.acquiredAt ?? null;
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

function compareAcquiredDesc(a, b) {
  const left = a.acquiredAt ?? null;
  const right = b.acquiredAt ?? null;
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left > right ? -1 : 1;
}

function compareLotId(a, b) {
  const left = a.lotId === null || a.lotId === undefined ? null : String(a.lotId);
  const right = b.lotId === null || b.lotId === undefined ? null : String(b.lotId);
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

function bySequence(a, b) {
  return (a.seq ?? 0) - (b.seq ?? 0);
}

/** The pieces in the order a lot-by-lot method takes them. */
function sortPieces(pieces, order) {
  if (order === "hifo") {
    return [...pieces].sort((a, b) => {
      const left = perUnitValue(a);
      const right = perUnitValue(b);
      if (left !== right) return left > right ? -1 : 1;
      return compareAcquiredAsc(a, b) || compareLotId(a, b) || bySequence(a, b);
    });
  }
  if (order === "lifo") {
    return [...pieces].sort((a, b) => compareAcquiredDesc(a, b) || bySequence(a, b));
  }
  return [...pieces].sort((a, b) => compareAcquiredAsc(a, b) || compareLotId(a, b) || bySequence(a, b));
}

function availableAt(piece, asOf) {
  if (asOf === null) return true;
  if (piece.acquiredAt === null) return true;
  return piece.acquiredAt <= asOf;
}

/** Units left after taking some away, without floating-point crumbs (Infinity stays). */
function subtract(units, take) {
  const left = units - take;
  if (!Number.isFinite(left)) return units;
  return cleanUnits(left);
}

/** Take `units` out of a piece, handing back how many were really there. */
function takeFrom(piece, units) {
  const take = cleanUnits(Math.min(piece.units, units));
  if (!(take > 0)) return 0;
  piece.units = subtract(piece.units, take);
  return take;
}

/* --------------------------------------------------------------- matching */

/** A sale's units out of the pieces its account holds, in the account's own order. */
function takeOrdered(state, disposition, order, saleUnits) {
  const asOf = isoDay(disposition.disposedAt);
  const pool = poolOf(state, disposition.accountId ?? null, disposition.asset ?? null)
    .filter((piece) => piece.units > 0 && availableAt(piece, asOf));
  const slices = [];
  let remaining = saleUnits;
  for (const piece of sortPieces(pool, order)) {
    if (!(remaining > 0)) break;
    const take = takeFrom(piece, remaining);
    if (!(take > 0)) continue;
    slices.push({ piece, units: take });
    remaining = subtract(remaining, take);
  }
  return { slices, remaining: remaining > 0 ? remaining : 0 };
}

/**
 * A sale's units out of the lots it names, in the order it names them. Units a named lot
 * cannot cover are left over rather than taken from a lot nobody named.
 */
function takeNamedLots(state, disposition, named, saleUnits) {
  const asOf = isoDay(disposition.disposedAt);
  const pool = sortPieces(poolOf(state, disposition.accountId ?? null, disposition.asset ?? null), "fifo");
  const slices = [];
  let remaining = saleUnits;
  for (const entry of named) {
    if (!(remaining > 0)) break;
    if (entry.lotId === null || entry.lotId === undefined) continue;
    const wanted = num(entry.units);
    let want = wanted === null ? remaining : Math.min(wanted, remaining);
    const lotId = String(entry.lotId);
    for (const piece of pool) {
      if (!(want > 0)) break;
      if (piece.units <= 0 || piece.lotId === null || String(piece.lotId) !== lotId) continue;
      if (!availableAt(piece, asOf)) continue;
      const take = takeFrom(piece, want);
      if (!(take > 0)) continue;
      slices.push({ piece, units: take });
      want = subtract(want, take);
      remaining = subtract(remaining, take);
    }
  }
  return { slices, remaining: remaining > 0 ? remaining : 0 };
}

/**
 * Take the units a broker's own row names out of the lots, so a later sale of the same
 * lot cannot use them twice. Nothing is prorated: the row keeps the broker's figures.
 */
function consumeNamedUnits(state, disposition) {
  const named = Array.isArray(disposition.matchedLots)
    ? disposition.matchedLots.filter((entry) => entry && typeof entry === "object")
    : [];
  const units = num(disposition.units);
  if (named.length === 0) {
    // A broker's row that names no lots still sold units out of the account, so they are taken
    // out of the lots and the next sale cannot use the same lot again. The lots acquired on the
    // day the row says come first (the row's own acquisition date is the best evidence of which
    // lot it was); what is left is taken in the order the sale names. Like a sale that names no
    // lots, that order is the account's standing order when the sale says it follows it, and
    // first in, first out otherwise: the ledger stores a standing order, but this engine only
    // applies it to a sale that asks for it, and a broker row is treated the same way. A row
    // that says it names specific lots but names none takes nothing, and a box total has no
    // units to take.
    if (!(units > 0) || disposition.idMethod === "specific") return;
    const account = state.accounts.get(String(disposition.accountId ?? "")) ?? null;
    const order = disposition.idMethod === "standing_order" && STANDING_ORDERS.has(account?.standingOrder)
      ? account.standingOrder
      : "fifo";
    const slices = [];
    let remaining = units;
    const day = isoDay(disposition.acquiredAt);
    if (day !== null) {
      const asOf = isoDay(disposition.disposedAt);
      const sameDay = poolOf(state, disposition.accountId ?? null, disposition.asset ?? null)
        .filter((piece) => piece.units > 0 && piece.acquiredAt === day && availableAt(piece, asOf));
      for (const piece of sortPieces(sameDay, order)) {
        if (!(remaining > 0)) break;
        const take = takeFrom(piece, remaining);
        if (!(take > 0)) continue;
        slices.push({ piece, units: take });
        remaining = subtract(remaining, take);
      }
    }
    if (remaining > 0) {
      const rest = takeOrdered(state, disposition, order, remaining);
      slices.push(...rest.slices);
      remaining = rest.remaining;
    }
    // If the lots taken carry a basis that is not the one the form reported, a later sale of the
    // same asset may be using lots the form meant to use: say so on those sales.
    const reported = num(disposition.reportedBasis);
    const priced = slices.length > 0 && remaining === 0 && slices.every((slice) => num(slice.piece.perUnitBasis) !== null);
    if (reported !== null && priced) {
      const taken = slices.reduce((sum, slice) => sum + slice.units * perUnitValue(slice.piece), 0);
      if (Math.abs(taken - reported) > Math.max(1, 0.01 * Math.max(Math.abs(taken), Math.abs(reported)))) {
        state.lastDrift = `an earlier sale of ${disposition.asset ?? "this asset"} on ${disposition.disposedAt} reported a basis of $${reported.toFixed(2)}, `
          + `but the lots it came out of carry $${round2(taken).toFixed(2)}, so this sale may be using the wrong lot: check which lots each sale used`;
      }
    }
    return;
  }
  takeNamedLots(state, disposition, named, units === null ? Number.POSITIVE_INFINITY : units);
}

/** Move units between two of the household's own accounts, keeping everything they held. */
function applyTransfer(state, transfer) {
  const from = transfer.fromAccountId ?? null;
  const to = transfer.toAccountId ?? null;
  const asset = transfer.asset ?? null;
  let remaining = cleanUnits(num(transfer.units));
  if (from === null || to === null || asset === null || !(remaining > 0) || from === to) return;

  const named = Array.isArray(transfer.lotIds) ? transfer.lotIds.map(String) : [];
  let candidates;
  if (named.length > 0) {
    candidates = [];
    const pool = poolOf(state, from, asset);
    for (const lotId of named) {
      for (const piece of pool) {
        if (piece.units <= 0 || piece.lotId === null || String(piece.lotId) !== lotId) continue;
        if (!candidates.includes(piece)) candidates.push(piece);
      }
    }
  } else {
    candidates = sortPieces(poolOf(state, from, asset).filter((piece) => piece.units > 0), "fifo");
  }

  for (const piece of candidates) {
    if (!(remaining > 0)) break;
    const take = takeFrom(piece, remaining);
    if (!(take > 0)) continue;
    addPiece(state, {
      lotId: piece.lotId ?? null,
      accountId: to,
      asset,
      units: take,
      perUnitBasis: piece.perUnitBasis ?? null,
      extraPerUnit: piece.extraPerUnit ?? 0,
      tackedDays: num(piece.tackedDays) ?? 0,
      acquiredAt: piece.acquiredAt ?? null,
      lot: piece.lot ?? null,
      kind: piece.kind ?? "buy",
      appliedWashLinks: [...(piece.appliedWashLinks ?? [])],
    });
    remaining = cleanUnits(remaining - take);
  }

  if (remaining > 0) {
    // Units the account did not hold: the transfer's own basis and date when it stated
    // them, and no basis at all when it did not (never a zero).
    const statedBasis = num(transfer.basis);
    addPiece(state, {
      lotId: null,
      accountId: to,
      asset,
      units: remaining,
      perUnitBasis: statedBasis === null ? null : statedBasis / remaining,
      extraPerUnit: 0,
      tackedDays: 0,
      acquiredAt: isoDay(transfer.acquiredAt),
      lot: null,
      kind: "unknown",
      appliedWashLinks: [],
    });
  }
}

/* -------------------------------------------------------------------- shares */

/**
 * One sale's proceeds and fees split over the pieces it came out of, by units. The last
 * piece takes whatever cents are left, so the pieces always add up to the sale's figure.
 */
function sharePieces(unitsList, saleUnits, totalProceeds, totalFee) {
  const count = unitsList.length;
  const added = unitsList.reduce((sum, units) => sum + (num(units) ?? 0), 0);
  const denominator = saleUnits > 0 ? saleUnits : (added > 0 ? added : 1);
  const shares = [];
  let assignedProceeds = 0;
  let assignedFee = 0;
  for (let index = 0; index < count; index++) {
    const units = num(unitsList[index]) ?? 0;
    const last = index === count - 1;
    let proceeds = null;
    if (totalProceeds !== null) {
      proceeds = last
        ? round2(totalProceeds - assignedProceeds)
        : round2(totalProceeds * units / denominator);
      assignedProceeds += proceeds ?? 0;
    }
    let feeShare = 0;
    if (totalFee > 0) {
      feeShare = last ? round2(totalFee - assignedFee) ?? 0 : round2(totalFee * units / denominator) ?? 0;
      assignedFee += feeShare;
    }
    shares.push({ proceeds, feeShare });
  }
  return shares;
}

/**
 * A sale's own adjustments, over its pieces in the same shares as its proceeds: an amount
 * of the whole sale belongs to the pieces by units, never to each of them whole.
 */
function splitAdjustments(adjustments, unitsList, saleUnits) {
  const list = Array.isArray(adjustments) ? adjustments : [];
  const count = unitsList.length;
  const perPiece = unitsList.map(() => []);
  if (list.length === 0 || count === 0) return perPiece;
  const added = unitsList.reduce((sum, units) => sum + (num(units) ?? 0), 0);
  const denominator = saleUnits > 0 ? saleUnits : (added > 0 ? added : 1);
  for (const adjustment of list) {
    const amount = num(adjustment?.amount);
    if (amount === null) {
      // An adjustment with no figure of its own is kept once, whole.
      perPiece[0].push({ ...adjustment });
      continue;
    }
    let assigned = 0;
    for (let index = 0; index < count; index++) {
      const units = num(unitsList[index]) ?? 0;
      const share = index === count - 1
        ? round2(amount - assigned) ?? 0
        : round2(amount * units / denominator) ?? 0;
      assigned += share;
      if (count === 1 || share !== 0) perPiece[index].push({ ...adjustment, amount: share });
    }
  }
  return perPiece;
}

/* --------------------------------------------------------------------- rows */

/**
 * The plain review notes a stored record (a sale or a lot) carries for itself, so a flag an
 * importer put on it reaches the row. The `proceeds_missing` code is left out: the row says
 * that in its own words.
 */
function recordReviews(record) {
  const list = Array.isArray(record?.needsReview)
    ? record.needsReview
    : (typeof record?.needsReview === "string" ? [record.needsReview] : []);
  return list.map((entry) => String(entry)).filter((entry) => entry !== "" && entry !== "proceeds_missing");
}

/** The check-before-filing notes a stored record carries for itself. */
function recordChecks(record) {
  return Array.isArray(record?.checkBeforeFiling)
    ? record.checkBeforeFiling.map((entry) => String(entry)).filter((entry) => entry !== "")
    : [];
}

/** A row that could not be worked out: no figure invented, and the reason in words. */
function blockedRow(disposition, reasons) {
  const record = disposition && typeof disposition === "object" ? disposition : {};
  const id = record.id === null || record.id === undefined ? "" : String(record.id);
  const reportedForm = typeof record.reportedForm === "string" && record.reportedForm !== ""
    ? record.reportedForm
    : "none";
  return {
    rowId: `${id}#1`,
    dispositionId: record.id ?? null,
    accountId: record.accountId ?? null,
    asset: record.asset ?? null,
    assetClass: record.assetClass ?? null,
    description: record.description ?? null,
    units: num(record.units),
    acquiredAt: isoDay(record.acquiredAt),
    acquiredLabel: null,
    disposedAt: isoDay(record.disposedAt),
    term: record.term === "short" || record.term === "long" ? record.term : null,
    proceeds: num(record.proceeds),
    basis: null,
    adjustments: [],
    reportedForm,
    basisReported: record.basisReported === true,
    brokerReported: BROKER_FORMS.has(reportedForm),
    lotId: null,
    needsBasis: true,
    needsReview: [...new Set([...reasons, ...recordReviews(record)])],
    notes: [],
    checkBeforeFiling: [...new Set(recordChecks(record))],
    appliedWashLinks: [],
    gainLoss: null,
  };
}

/**
 * The basis a piece's units carry, and the terms their holding period is read on: a plain
 * lot at its own cost, an inherited lot at the value at the date of death, and a gift at
 * whichever of its two bases the sale's own figure puts it on.
 */
function basisOfPiece(piece, used, share, disposedAt) {
  const lot = piece.lot ?? null;
  const kind = piece.kind ?? (lot ? String(lot.acquisitionType ?? "buy") : "unknown");
  const outcome = {
    basis: null,
    needsBasis: false,
    acquiredAt: piece.acquiredAt ?? null,
    acquiredLabel: null,
    term: null,
    reasons: [],
    notes: [],
  };
  const lotUnits = lot && num(lot.units) > 0 ? num(lot.units) : (used > 0 ? used : 1);
  const fraction = lotUnits > 0 ? used / lotUnits : 1;
  const extra = num(piece.extraPerUnit) ?? 0;

  if (!lot) {
    // Units no lot stands behind: the transfer's own basis when it stated one, and a row
    // that asks for the basis when nobody did.
    if (piece.perUnitBasis === null || piece.perUnitBasis === undefined) {
      outcome.needsBasis = true;
      outcome.reasons.push(`no lots found for ${unitsText(used)} units: basis needed`);
    } else {
      outcome.basis = round2(used * piece.perUnitBasis + used * extra);
    }
    return outcome;
  }

  if (kind === "inheritance") {
    // The basis of an inherited lot is the value at the date of death, and only that: the
    // cost an earlier owner paid says nothing about it, so a lot nobody gave a date-of-death
    // value to asks for one instead of reading its cost as the value.
    const atDeath = num(lot.fmvAtDeath);
    if (atDeath === null) {
      outcome.needsBasis = true;
      outcome.reasons.push("the value of this inherited lot at the date of death is not known: basis needed");
    } else {
      outcome.basis = round2(atDeath * fraction);
    }
    outcome.acquiredAt = isoDay(lot.acquiredAt) ?? outcome.acquiredAt;
    outcome.acquiredLabel = "INHERITED";
    outcome.term = "long";
    outcome.notes.push("inherited");
    return outcome;
  }

  if (kind === "gift") {
    const donorBasis = num(lot.donorBasis);
    const fmvAtGift = num(lot.fmvAtGift);
    const donorAcquiredAt = isoDay(lot.donorAcquiredAt);
    const giftDate = isoDay(lot.acquiredAt) ?? outcome.acquiredAt;
    // The gift date read on its own: when it is already long, no earlier date from the
    // donor can make the row short, so a donor date nobody recorded changes nothing.
    const giftDateLong = giftDate !== null && isLongTerm(giftDate, disposedAt) === true;
    // The donor's basis and the donor's date go together: with only the gift date, a row
    // that is still short on that date has no settled holding period.
    const applyDonorDate = () => {
      outcome.acquiredAt = donorAcquiredAt ?? giftDate;
      if (donorAcquiredAt !== null) return;
      if (giftDateLong) {
        outcome.notes.push("the donor's acquisition date is not known, so the gift date was used");
      } else {
        outcome.reasons.push(GIFT_DONOR_DATE_REASON);
      }
    };
    if (donorBasis === null) {
      outcome.needsBasis = true;
      outcome.reasons.push("the basis this gift had when it was given is not known: basis needed");
      return outcome;
    }
    if (fmvAtGift === null) {
      outcome.needsBasis = true;
      outcome.reasons.push("the value of this gift when it was given is not known: basis needed");
      return outcome;
    }
    if (share.proceeds === null) {
      // Which of the two bases applies is decided by what the sale brought in, and nobody
      // recorded that yet.
      outcome.needsBasis = true;
      outcome.reasons.push("the proceeds of this sale are not known yet, so the gift's basis cannot be settled");
      return outcome;
    }
    const net = round2(share.proceeds - share.feeShare) ?? 0;
    const donor = round2(donorBasis * fraction) ?? 0;
    const fmv = round2(fmvAtGift * fraction) ?? 0;
    if (donor <= fmv) {
      // The donor paid less than the value at the gift: the donor's basis and date always.
      outcome.basis = donor;
      applyDonorDate();
    } else if (net > donor) {
      outcome.basis = donor;
      applyDonorDate();
    } else if (net < fmv) {
      outcome.basis = fmv;
      outcome.acquiredAt = giftDate;
    } else {
      outcome.basis = net;
      outcome.acquiredAt = giftDate;
      outcome.notes.push("gift sold between its two bases: no gain or loss");
      outcome.notes.push("holding period in the no-gain-no-loss zone not settled; check");
      // The no-gain zone is still a term to settle, and it turns on the donor's date too.
      if (donorAcquiredAt === null && !giftDateLong) outcome.reasons.push(GIFT_DONOR_DATE_REASON);
    }
    if (outcome.acquiredAt === null) {
      outcome.reasons.push("the date this gift was acquired is not known, so the holding period cannot be settled");
    }
    return outcome;
  }

  // A plain lot: its own cost and fees, per unit, or a row that asks for the basis.
  if (lot.needsBasis === true || num(lot.cost) === null || piece.perUnitBasis === null || piece.perUnitBasis === undefined) {
    outcome.needsBasis = true;
    outcome.reasons.push("this lot's basis is not known yet: basis needed");
  } else {
    outcome.basis = round2(used * piece.perUnitBasis + used * extra);
  }
  return outcome;
}

/** One row for one piece of one sale. */
function pieceRow(disposition, slice, share, index, context) {
  const piece = slice.piece;
  const used = slice.units;
  const outcome = basisOfPiece(piece, used, share, disposition.disposedAt);
  const reasons = [...outcome.reasons];
  const notes = [...outcome.notes];

  // The effective acquisition date: a wash-sale replacement lot tacks the days the washed
  // units were held, so the mark the holding period is read against moves back with them.
  let acquiredAt = outcome.acquiredAt ?? null;
  const tacked = num(piece.tackedDays) ?? 0;
  if (tacked > 0 && acquiredAt !== null) acquiredAt = addDays(acquiredAt, -tacked) ?? acquiredAt;

  let term = outcome.term;
  if (!term) {
    const long = acquiredAt === null ? null : isLongTerm(acquiredAt, disposition.disposedAt);
    if (long !== null) term = long ? "long" : "short";
    else if (disposition.term === "short" || disposition.term === "long") term = disposition.term;
    if (!term) reasons.push("the holding period is not known: the acquired date is missing");
  }

  const adjustments = [];
  for (const adjustment of context.adjustments ?? []) adjustments.push({ ...adjustment });
  // A sale's own fees are never netted into its proceeds: they are an adjustment of their
  // own, over the pieces in the same shares as the proceeds. A broker's form already has
  // them out of its proceeds figure, so they are an adjustment only when the record says
  // its proceeds are gross — and never twice.
  const feeAlreadyCoded = adjustments.some((adjustment) => String(adjustment.code) === "E");
  const feesInProceeds = !context.broker || context.proceedsAre === "gross";
  if (context.saleFee > 0 && share.feeShare > 0 && feesInProceeds && !feeAlreadyCoded) {
    adjustments.push({ code: "E", amount: round2(-share.feeShare) });
  }

  const proceeds = share.proceeds;
  if (proceeds === null) reasons.push("the proceeds of this sale are not known yet");
  let gainLoss = null;
  const basis = outcome.basis;
  if (proceeds !== null && basis !== null) gainLoss = round2(proceeds - basis + sumAmounts(adjustments));

  const id = disposition.id === null || disposition.id === undefined ? "" : String(disposition.id);
  return {
    rowId: `${id}#${index + 1}`,
    dispositionId: disposition.id ?? null,
    accountId: disposition.accountId ?? piece.accountId ?? null,
    asset: disposition.asset ?? piece.asset ?? null,
    assetClass: disposition.assetClass ?? piece.lot?.assetClass ?? null,
    description: disposition.description ?? null,
    units: used,
    acquiredAt,
    acquiredLabel: outcome.acquiredLabel,
    disposedAt: disposition.disposedAt ?? null,
    term,
    proceeds,
    basis,
    adjustments,
    reportedForm: context.reportedForm,
    basisReported: context.broker ? false : disposition.basisReported === true,
    brokerReported: context.broker,
    lotId: piece.lotId ?? null,
    needsBasis: outcome.needsBasis,
    needsReview: [...new Set([...reasons, ...recordReviews(disposition), ...recordReviews(piece.lot)])],
    notes: [...new Set(notes)],
    checkBeforeFiling: [...new Set(recordChecks(disposition))],
    appliedWashLinks: [...(piece.appliedWashLinks ?? [])],
    gainLoss,
  };
}

/**
 * What the units a broker's row named carry besides the broker's own basis: the extra
 * basis of a wash sale already taken onto their lot, the days that loss tacked on, and
 * the links that did it (so the same link is never applied twice).
 */
function carriedWashOf(slices) {
  let basis = 0;
  let tackedDays = 0;
  const links = [];
  for (const slice of slices) {
    const extra = num(slice.piece.extraPerUnit) ?? 0;
    if (extra !== 0) basis += slice.units * extra;
    const tacked = num(slice.piece.tackedDays) ?? 0;
    if (tacked > tackedDays) tackedDays = tacked;
    for (const key of slice.piece.appliedWashLinks ?? []) {
      if (!links.includes(key)) links.push(key);
    }
  }
  return { basis: round2(basis) ?? 0, tackedDays, links };
}

/** The row a broker's own figures make: one row for the sale, and nothing recomputed. */
function brokerRow(disposition, carried = null) {
  const record = disposition;
  const id = record.id === null || record.id === undefined ? "" : String(record.id);
  const reportedForm = String(record.reportedForm);
  const box = typeof record.box === "string" && record.box !== "" ? record.box : "unknown";
  const proceeds = num(record.proceeds);
  const basis = num(record.reportedBasis);
  const reasons = [];

  let term = record.term === "short" || record.term === "long" ? record.term : null;
  if (!term) {
    if (SHORT_TERM_BOXES.has(box)) term = "short";
    else if (LONG_TERM_BOXES.has(box)) term = "long";
  }
  const acquiredAt = isoDay(record.acquiredAt)
    ?? (typeof record.acquiredAt === "string" && record.acquiredAt.trim() !== "" ? record.acquiredAt : null);
  if (!term && isoDay(acquiredAt) !== null) {
    const long = isLongTerm(acquiredAt, record.disposedAt);
    if (long !== null) term = long ? "long" : "short";
  }
  if (!term) reasons.push(`holding period unknown (box ${box} code)`);

  const adjustments = copyAdjustments(record.adjustments);
  // A broker's proceeds already have the sale's fees out of them, so the fees are a code E
  // adjustment of their own only when the record says its proceeds are gross.
  const fees = Math.max(0, num(record.fees) ?? 0);
  const feeAlreadyCoded = adjustments.some((adjustment) => String(adjustment.code) === "E");
  if (record.proceedsAre === "gross" && fees > 0 && !feeAlreadyCoded) {
    adjustments.push({ code: "E", amount: round2(-fees) });
  }
  const named = Array.isArray(record.matchedLots)
    ? record.matchedLots.filter((entry) => entry && typeof entry === "object" && entry.lotId !== null)
    : [];
  const lotId = named.length === 1 ? String(named[0].lotId) : null;

  // The basis a wash sale already took onto this lot is not the broker's: it is a code B
  // adjustment of its own, and the broker's own basis and proceeds stay as reported.
  const carriedBasis = num(carried?.basis) ?? 0;
  if (carriedBasis > 0) adjustments.push({ code: BASIS_ADJUSTMENT_CODE, amount: round2(-carriedBasis) });

  // The days a wash sale tacked onto the lot move its holding period, but the box is the
  // broker's: the row says the two disagree rather than moving to another box. A row whose
  // own acquisition column carries no date reads the date the named lot was acquired on,
  // and a row with no date anywhere asks for review instead of guessing a box.
  const tackedDays = num(carried?.tackedDays) ?? 0;
  if (tackedDays > 0) {
    const dated = isoDay(acquiredAt) ?? isoDay(carried?.acquiredAt);
    if (dated === null) {
      reasons.push(HOLDING_PERIOD_DATE_UNKNOWN_REASON);
    } else {
      const effective = addDays(dated, -tackedDays);
      const long = effective === null ? null : isLongTerm(effective, record.disposedAt);
      if (long !== null && term !== null && term !== (long ? "long" : "short")) {
        reasons.push(HOLDING_PERIOD_TACK_REASON);
      }
    }
  }

  return {
    rowId: id,
    dispositionId: record.id ?? null,
    accountId: record.accountId ?? null,
    asset: record.asset ?? null,
    assetClass: record.assetClass ?? null,
    description: record.description ?? null,
    units: num(record.units),
    acquiredAt,
    acquiredLabel: null,
    disposedAt: record.disposedAt ?? null,
    term,
    proceeds,
    basis,
    adjustments,
    reportedForm,
    basisReported: typeof record.basisReported === "boolean" ? record.basisReported : BASIS_REPORTED_BOXES.has(box),
    brokerReported: true,
    lotId,
    needsBasis: false,
    needsReview: [...new Set([...reasons, ...recordReviews(record)])],
    notes: [],
    checkBeforeFiling: [...new Set(recordChecks(record))],
    appliedWashLinks: Array.isArray(carried?.links) ? [...carried.links] : [],
    gainLoss: proceeds === null ? null : round2(proceeds - basis + sumAmounts(adjustments)),
  };
}

/** Every row one disposition makes. */
function rowsFor(state, disposition) {
  const record = disposition;
  const reportedForm = typeof record.reportedForm === "string" && record.reportedForm !== ""
    ? record.reportedForm
    : "none";
  const broker = BROKER_FORMS.has(reportedForm);
  const reportedBasis = num(record.reportedBasis);
  const proceeds = num(record.proceeds);
  const saleFee = Math.max(0, num(record.fees) ?? 0);
  const saleUnits = num(record.units);

  // A broker's row with the basis on it keeps the broker's figures exactly, as one row.
  if (broker && reportedBasis !== null) {
    const brokerNamed = Array.isArray(record.matchedLots)
      ? record.matchedLots.filter((entry) => entry && typeof entry === "object" && entry.lotId !== null)
      : [];
    let carried = null;
    if (brokerNamed.length === 1) {
      // The row names one lot, so the units it sold can be read off that lot's pieces:
      // they still come out of the inventory, and the basis they carry comes with them.
      const wanted = num(record.units);
      const taken = takeNamedLots(state, record, brokerNamed, wanted === null ? Number.POSITIVE_INFINITY : wanted);
      carried = carriedWashOf(taken.slices);
      // The date the named lot was acquired on, for a row whose own acquisition column
      // carries nothing a holding period can be read from ("VARIOUS", or nothing at all).
      const lotDates = taken.slices
        .map((slice) => slice.piece?.acquiredAt ?? null)
        .filter((day) => day !== null);
      carried.acquiredAt = lotDates.length > 0 ? lotDates[0] : null;
    } else {
      consumeNamedUnits(state, record);
    }
    return [brokerRow(record, carried)];
  }

  if (!(saleUnits > 0)) {
    return [blockedRow(record, ["the number of units sold is not recorded: it needs review before filing"])];
  }

  const named = Array.isArray(record.matchedLots)
    ? record.matchedLots.filter((entry) => entry && typeof entry === "object")
    : [];
  let taken;
  if (named.length > 0) {
    taken = takeNamedLots(state, record, named, saleUnits);
  } else if (record.idMethod === "standing_order") {
    const account = state.accounts.get(String(record.accountId ?? "")) ?? null;
    const order = typeof account?.standingOrder === "string" ? account.standingOrder : null;
    if (!STANDING_ORDERS.has(order)) {
      return [blockedRow(record, [
        "the sale follows the account's standing order, but this account has no standing order recorded: it needs review before filing",
      ])];
    }
    taken = takeOrdered(state, record, order, saleUnits);
  } else if (record.idMethod === "specific") {
    return [blockedRow(record, [
      "the sale says it names specific lots, but no lot was named on it: it needs review before filing",
    ])];
  } else {
    // No identification method given: first in, first out.
    taken = takeOrdered(state, record, "fifo", saleUnits);
  }

  const slices = taken.slices;
  if (taken.remaining > 0) {
    // Units no lot covers are a piece of their own, with no basis to state.
    slices.push({
      piece: {
        lotId: null,
        accountId: record.accountId ?? null,
        asset: record.asset ?? null,
        perUnitBasis: null,
        extraPerUnit: 0,
        tackedDays: 0,
        acquiredAt: null,
        lot: null,
        kind: "unknown",
        appliedWashLinks: [],
      },
      units: taken.remaining,
    });
  }

  const context = {
    broker,
    reportedForm,
    saleFee,
    proceedsAre: typeof record.proceedsAre === "string" ? record.proceedsAre : null,
    adjustments: broker ? copyAdjustments(record.adjustments) : [],
  };
  const unitsList = slices.map((slice) => slice.units);
  const shares = sharePieces(unitsList, saleUnits, proceeds, saleFee);
  const perPieceAdjustments = splitAdjustments(context.adjustments, unitsList, saleUnits);
  return slices.map((slice, index) => pieceRow(record, slice, shares[index], index, {
    ...context,
    adjustments: perPieceAdjustments[index],
  }));
}

/* -------------------------------------------------------------------- entry */

/**
 * The rows of every disposition disposed of in `year`: one row per piece of a lot the sale
 * came out of (`<dispositionId>#<n>`), or one row for a broker's own figures
 * (`<dispositionId>`). Sorted by sale date, then by row id.
 *
 * Every event of the years up to and including `year` is walked in date order — transfers
 * before dispositions on the same day, then by id — so an earlier sale or a self-transfer
 * has already taken or moved the units a later sale can reach. The sales made in an account
 * nobody is taxed on make no row: they are handed back beside the rows, as a non-enumerable
 * `retirementSales` list of `{ lotId, units, disposedAt }`, so a reader of the lots can
 * still see the units those sales took out without a plain comparison of the rows changing.
 */
export function matchDispositions(ledger, year) {
  const data = ledger && typeof ledger === "object" ? ledger : {};
  const askedYear = num(year);

  const state = createState(liveRecords(data.lots), liveRecords(data.washLinks), liveRecords(data.accounts));

  const events = [];
  for (const transfer of liveRecords(data.transfers)) {
    const date = isoDay(transfer.transferredAt);
    if (date === null) continue;
    const eventYear = yearOf(date);
    if (askedYear !== null && eventYear !== null && eventYear > askedYear) continue;
    events.push({ date, order: 0, id: String(transfer.id ?? ""), kind: "transfer", record: transfer });
  }
  for (const disposition of liveRecords(data.dispositions)) {
    const date = isoDay(disposition.disposedAt);
    if (date === null) continue;
    const eventYear = yearOf(date);
    if (askedYear !== null && eventYear !== null && eventYear > askedYear) continue;
    events.push({ date, order: 1, id: String(disposition.id ?? ""), kind: "disposition", record: disposition });
  }
  events.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    if (a.id === b.id) return 0;
    return a.id < b.id ? -1 : 1;
  });

  /** Whether a row's account is one nobody is taxed on, so it makes no line on the form. */
  const inRetirementAccount = (row) => {
    const id = row?.accountId;
    if (id === null || id === undefined) return false;
    return RETIREMENT_ACCOUNT_TYPES.has(state.accounts.get(String(id))?.accountType);
  };

  const rows = [];
  // The sales an account nobody is taxed on made: no line on the form, and the units are
  // still sold out of the lot for anything read after them.
  const retirementSales = [];
  for (const event of events) {
    if (event.kind === "transfer") {
      applyTransfer(state, event.record);
      continue;
    }
    let produced;
    state.lastDrift = null;
    try {
      produced = rowsFor(state, event.record);
    } catch {
      produced = [blockedRow(event.record, ["this sale could not be matched to its lots: it needs review before filing"])];
    }
    const driftKey = `${event.record.accountId ?? ""}\u0000${event.record.asset ?? ""}`;
    const earlierDrift = state.drift?.get(driftKey) ?? null;
    if (state.lastDrift) {
      if (!state.drift) state.drift = new Map();
      state.drift.set(driftKey, earlierDrift ?? state.lastDrift);
    }
    for (const row of produced) {
      if (earlierDrift !== null) row.needsReview = [...new Set([...(Array.isArray(row.needsReview) ? row.needsReview : []), earlierDrift])];
      if (askedYear !== null && yearOf(row.disposedAt) !== askedYear) continue;
      // The units were taken from the inventory above, so a later sale and a replacement
      // look still see them; the row itself has no line on the form.
      if (inRetirementAccount(row)) {
        retirementSales.push({
          lotId: row.lotId ?? null,
          units: row.units ?? null,
          disposedAt: row.disposedAt ?? null,
        });
        continue;
      }
      rows.push(row);
    }
  }

  rows.sort((a, b) => {
    const left = a.disposedAt ?? "";
    const right = b.disposedAt ?? "";
    if (left !== right) return left < right ? -1 : 1;
    const leftId = String(a.rowId ?? "");
    const rightId = String(b.rowId ?? "");
    if (leftId === rightId) return 0;
    return leftId < rightId ? -1 : 1;
  });
  // The retirement sales travel with the rows but off the list itself, so a plain
  // comparison of the rows is unaffected and the wash pass can still see the units those
  // sales took out of the lots.
  Object.defineProperty(rows, "retirementSales", {
    value: retirementSales,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return rows;
}