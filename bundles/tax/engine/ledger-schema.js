/**
 * Crow Tax — the household ledger's shape.
 *
 * One record per thing the household owns or did with an investment: an account, a lot,
 * a disposition, a transfer between the household's own accounts, a wash-sale link, an
 * income item, or a loss carryover. This module holds only the shape: the kinds, the
 * table each kind lives in, the values each field may take, and the rules a record has
 * to meet before it is stored. It touches no database and imports nothing, so the
 * storage layer (server/ledger-db.js) and the panel can share it.
 *
 * The kind names are the API names; the table names carry the `tax_` prefix, because the
 * database is shared with the rest of Crow.
 *
 * A validation message is written for the person reading it, not for a developer: it says
 * what is wrong and which field it is, in plain words, and never shows an internal label.
 */

export const DEFAULT_HOUSEHOLD = "default";

/** The kinds of record, in the order they are usually filled in. */
export const LEDGER_KINDS = Object.freeze([
  "accounts",
  "lots",
  "dispositions",
  "transfers",
  "wash_links",
  "income_items",
  "carryovers",
]);

/** kind → the table it is stored in. */
export const TABLE_OF = Object.freeze(
  Object.fromEntries(LEDGER_KINDS.map((kind) => [kind, `tax_${kind}`])),
);

export const ACCOUNT_TYPES = Object.freeze(["taxable", "ira", "roth_ira", "employer_plan"]);
export const OWNERS = Object.freeze(["taxpayer", "spouse", "joint"]);
export const ASSET_CLASSES = Object.freeze(["stock", "fund", "digital_asset"]);
export const ACQUISITION_TYPES = Object.freeze([
  "buy", "reward", "airdrop", "transfer_in", "gift", "inheritance",
]);
export const DISPOSITION_BOXES = Object.freeze([
  "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "unknown",
]);
/** How a sale picks which of the household's lots it came out of. */
export const DISPOSITION_ID_METHODS = Object.freeze(["fifo", "specific", "standing_order"]);
/** What happened to the asset: it was sold, swapped for another digital asset, spent,
 * used to pay a fee, or a stablecoin was redeemed. */
export const DISPOSITION_TYPES = Object.freeze([
  "sale", "crypto_to_crypto", "spend", "fee_payment", "stablecoin_redemption",
]);
/** The form a figure was reported on, when it was reported on one at all. */
export const DISPOSITION_REPORTED_FORMS = Object.freeze(["1099-B", "1099-DA", "none"]);
/** Whether a sale's proceeds figure still has the sale's fees in it (gross) or already has
 * them taken out (net). A broker's form reports proceeds net of the fees unless the record
 * says otherwise. */
export const DISPOSITION_PROCEEDS_ARE = Object.freeze(["gross", "net"]);
/** A review note a disposition may carry: the proceeds figure is not known yet. */
export const PROCEEDS_MISSING = "proceeds_missing";
/** The allocation method an account can record for its digital assets. */
export const REV_PROC_2024_28_METHODS = Object.freeze([
  "unspecified", "specific_unit", "global_allocation",
]);
export const FILING_STATUSES = Object.freeze(["single", "mfj", "mfs", "hoh", "qw"]);
/** Where a carryover's figures came from: the prior year's Crow return, or guided entry. */
export const CARRY_SOURCES = Object.freeze(["prior_return", "guided_entry"]);

/** A record that cannot be stored as given. The message is meant for the person. */
export class LedgerValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "LedgerValidationError";
  }
}

function fail(message) {
  throw new LedgerValidationError(message);
}

const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(value) {
  if (typeof value !== "string") return false;
  const match = DATE_SHAPE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

/* ---------------------------------------------------------------- field rules */

function text(value, message) {
  if (typeof value !== "string" || value.trim() === "") fail(message);
  return value;
}

function maybeText(value, message) {
  if (value === undefined || value === null || value === "") return undefined;
  return text(value, message);
}

function amount(value, message, { min = null } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(message);
  if (min !== null && value < min) fail(message);
  return value;
}

function optionalAmount(value, message, { min = null } = {}) {
  if (value === undefined || value === null) return undefined;
  return amount(value, message, { min });
}

function optionalText(value, message) {
  if (value === undefined || value === null) return undefined;
  return text(value, message);
}

/** The review notes a record carries, as a list, however it was given. */
function reviewNotes(value) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map((entry) => String(entry));
}

function oneOf(value, allowed, message) {
  if (!allowed.includes(value)) fail(message);
  return value;
}

function flag(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "boolean") fail("That yes-or-no answer has to be a yes or a no.");
  return value;
}

const DATE_MESSAGE = "That date has to be a real calendar date written as YYYY-MM-DD.";

/* ------------------------------------------------------------ per-kind rules */

function normalizeAccount(fields, out) {
  out.name = text(fields.name, "An account needs a name.");
  out.accountType = oneOf(
    fields.accountType,
    ACCOUNT_TYPES,
    "That account type is not one this ledger keeps. Choose one of: taxable, individual retirement account, Roth individual retirement account, employer plan.",
  );
  out.owner = oneOf(
    fields.owner,
    OWNERS,
    "That owner is not one this ledger keeps. Choose taxpayer, spouse or joint.",
  );
  out.custodian = maybeText(fields.custodian, "The custodian has to be a name in words.");
  out.closed = flag(fields.closed, false);
  out.revProc202428Method = fields.revProc202428Method === undefined || fields.revProc202428Method === null
    ? "unspecified"
    : oneOf(
      fields.revProc202428Method,
      REV_PROC_2024_28_METHODS,
      "That digital-asset allocation method is not one this ledger keeps. Choose unspecified, specific unit or global allocation.",
    );
  // The allocation itself: when it was made and where it is written down. Both are
  // optional, because most accounts have no allocation to record.
  if (fields.allocationDate !== undefined && fields.allocationDate !== null) {
    if (!isIsoDate(fields.allocationDate)) {
      fail("The allocation date has to be a real calendar date written as YYYY-MM-DD.");
    }
    out.allocationDate = fields.allocationDate;
  }
  const location = optionalText(
    fields.allocationRecordLocation,
    "The place an allocation is written down has to be words, such as the record's name and page.",
  );
  if (location !== undefined) out.allocationRecordLocation = location;
  return out;
}

function normalizeLot(fields, out) {
  out.accountId = text(fields.accountId, "A lot has to belong to an account.");
  out.asset = text(fields.asset, "A lot needs the asset it holds.");
  out.assetClass = oneOf(
    fields.assetClass,
    ASSET_CLASSES,
    "That asset class is not one this ledger keeps. Choose stock, fund or digital asset.",
  );
  out.units = amount(fields.units, "A lot needs more than zero units.", { min: Number.MIN_VALUE });
  if (!(out.units > 0)) fail("A lot needs more than zero units.");
  out.acquiredAt = isIsoDate(fields.acquiredAt)
    ? fields.acquiredAt
    : fail("A lot needs the date it was acquired, as YYYY-MM-DD.");
  const needsBasis = flag(fields.needsBasis, false);
  if (needsBasis) out.needsBasis = true;
  const cost = optionalAmount(fields.cost, "A lot's cost has to be a number of dollars, and not below zero.", { min: 0 });
  if (cost === undefined) {
    if (!needsBasis) fail("A lot needs its cost, or a note that the cost is not known yet.");
  } else {
    out.cost = cost;
  }
  out.fees = optionalAmount(fields.fees, "A lot's fees have to be a number of dollars, and not below zero.", { min: 0 }) ?? 0;
  out.acquisitionType = oneOf(
    fields.acquisitionType,
    ACQUISITION_TYPES,
    "That way of acquiring the lot is not one this ledger keeps. Choose bought, reward, airdrop, transferred in, gift or inheritance.",
  );
  // Whether the broker reported the basis: kept only when it was given. A lot nobody has
  // said anything about is neither covered nor noncovered.
  if (fields.covered !== undefined && fields.covered !== null) out.covered = flag(fields.covered, false);
  if (fields.owner !== undefined && fields.owner !== null && fields.owner !== "") {
    out.owner = oneOf(
      fields.owner,
      OWNERS,
      "That owner is not one this ledger keeps. Choose taxpayer, spouse or joint.",
    );
  }
  return out;
}

function normalizeDisposition(fields, out) {
  out.disposedAt = isIsoDate(fields.disposedAt) ? fields.disposedAt : fail(DATE_MESSAGE);

  // A figure nobody knows stays missing: it is null, never a zero, and a record may
  // carry it missing only when it is also flagged for review.
  const notes = reviewNotes(fields.needsReview);
  if (fields.proceeds === undefined || fields.proceeds === null) {
    if (!notes.includes(PROCEEDS_MISSING)) {
      fail("A sale needs the amount it brought in, as a number of dollars.");
    }
    out.proceeds = null;
  } else {
    out.proceeds = amount(fields.proceeds, "A sale needs the amount it brought in, as a number of dollars.");
  }

  out.box = fields.box === undefined || fields.box === null
    ? "unknown"
    : oneOf(
      fields.box,
      DISPOSITION_BOXES,
      "That form box is not one of the boxes this ledger knows. Choose one of A to L, or unknown.",
    );

  if (fields.idMethod !== undefined && fields.idMethod !== null) {
    out.idMethod = oneOf(
      fields.idMethod,
      DISPOSITION_ID_METHODS,
      "That way of choosing which lot was sold is not one this ledger keeps. Choose first in first out, specific lots, or the standing order.",
    );
  }
  if (fields.type !== undefined && fields.type !== null) {
    out.type = oneOf(
      fields.type,
      DISPOSITION_TYPES,
      "That kind of sale is not one this ledger keeps. Choose a sale, a swap of one digital asset for another, a spend, a fee paid with the asset, or a stablecoin redemption.",
    );
  }
  const fees = optionalAmount(fields.fees, "The fees a sale cost have to be a number of dollars, and not below zero.", { min: 0 });
  if (fees !== undefined) out.fees = fees;
  if (fields.reportedForm !== undefined && fields.reportedForm !== null) {
    out.reportedForm = oneOf(
      fields.reportedForm,
      DISPOSITION_REPORTED_FORMS,
      "That form is not one this ledger knows. Choose 1099-B, 1099-DA or none.",
    );
  }
  const reportedBasis = optionalAmount(fields.reportedBasis, "The basis a form reported has to be a number of dollars.");
  if (reportedBasis !== undefined) out.reportedBasis = reportedBasis;
  // Whether the proceeds figure still has the sale's fees in it. Most records say nothing,
  // which for a broker's form means the proceeds are net of them.
  if (fields.proceedsAre !== undefined && fields.proceedsAre !== null) {
    out.proceedsAre = oneOf(
      fields.proceedsAre,
      DISPOSITION_PROCEEDS_ARE,
      "Whether a sale's proceeds include its fees is answered gross or net: gross means the fees are still to come off, net means they are already out of the figure.",
    );
  }

  if (fields.matchedLots !== undefined && fields.matchedLots !== null) {
    if (!Array.isArray(fields.matchedLots)) fail("The lots a sale matched have to be a list.");
    out.matchedLots = fields.matchedLots.map((lot) => {
      if (!lot || typeof lot !== "object") fail("Every matched lot has to name the lot and the units it covers.");
      const lotId = text(lot.lotId, "Every matched lot needs the id of the lot it came out of.");
      const units = amount(
        lot.units,
        "The units one matched lot covers have to be a number of units, and more than zero.",
        { min: Number.MIN_VALUE },
      );
      return { ...lot, lotId, units };
    });
  }

  if (fields.adjustments !== undefined && fields.adjustments !== null) {
    if (!Array.isArray(fields.adjustments)) fail("The adjustments on a sale have to be a list.");
    out.adjustments = fields.adjustments.map((adjustment) => {
      if (!adjustment || typeof adjustment !== "object") {
        fail("Every adjustment needs its code and the amount it changes.");
      }
      const code = text(adjustment.code, "Every adjustment needs its code, such as W for a wash sale.");
      const changed = amount(
        adjustment.amount,
        "The amount an adjustment changes has to be a number of dollars.",
      );
      return { ...adjustment, code, amount: changed };
    });
  }

  // Everything else is kept as given: basis and its flags, the reported figures, the
  // description, the acquisition date, the holding period, and whatever an importer or
  // a reviewer added. A missing basis stays missing (needsBasis), never a zero.
  return out;
}

function normalizeTransfer(fields, out) {
  out.fromAccountId = text(fields.fromAccountId, "A transfer needs the account it came out of.");
  out.toAccountId = text(fields.toAccountId, "A transfer needs the account it went into.");
  out.asset = text(fields.asset, "A transfer needs the asset it moved.");
  out.units = amount(fields.units, "A transfer needs more than zero units.", { min: Number.MIN_VALUE });
  if (!(out.units > 0)) fail("A transfer needs more than zero units.");
  out.transferredAt = isIsoDate(fields.transferredAt) ? fields.transferredAt : fail(DATE_MESSAGE);
  // Optional: which lots moved, what their basis was, and when they were acquired.
  if (fields.lotIds !== undefined && fields.lotIds !== null) {
    if (!Array.isArray(fields.lotIds)) fail("The lots a transfer moved have to be a list.");
    out.lotIds = fields.lotIds.map((lotId) => text(
      lotId,
      "Every lot a transfer moved has to be named by its id, in words.",
    ));
  }
  const basis = optionalAmount(fields.basis, "A transfer's basis has to be a number of dollars, and not below zero.", { min: 0 });
  if (basis !== undefined) out.basis = basis;
  if (fields.acquiredAt !== undefined && fields.acquiredAt !== null) {
    if (!isIsoDate(fields.acquiredAt)) fail(DATE_MESSAGE);
    out.acquiredAt = fields.acquiredAt;
  }
  return out;
}

function normalizeWashLink(fields, out) {
  out.lossDispositionId = text(fields.lossDispositionId, "A wash-sale link needs the sale that took the loss.");
  out.replacementLotId = text(fields.replacementLotId, "A wash-sale link needs the lot that replaced it.");
  out.disallowedAmount = amount(
    fields.disallowedAmount,
    "The loss a wash sale sets aside has to be a number of dollars, and not below zero.",
    { min: 0 },
  );
  out.basisAdjustment = amount(
    fields.basisAdjustment,
    "The basis the replacement lot takes on has to be a number of dollars.",
  );
  return out;
}

function normalizeIncomeItem(fields, out) {
  out.kind = text(fields.kind, "An income item needs its kind, such as interest, a dividend or a staking reward.");
  out.receivedAt = isIsoDate(fields.receivedAt) ? fields.receivedAt : fail(DATE_MESSAGE);
  out.amount = amount(fields.amount, "An income item needs the amount received, as a number of dollars.");
  out.accountId = maybeText(fields.accountId, "The account has to be the name of one of the household's accounts.");
  out.asset = maybeText(fields.asset, "The asset has to be text, such as a ticker.");
  return out;
}

function normalizeCarryover(fields, out) {
  out.shortTerm = amount(
    fields.shortTerm,
    "The short-term loss carried over has to be a number of dollars, and not below zero.",
    { min: 0 },
  );
  out.longTerm = amount(
    fields.longTerm,
    "The long-term loss carried over has to be a number of dollars, and not below zero.",
    { min: 0 },
  );
  out.filingStatusAtOrigin = oneOf(
    fields.filingStatusAtOrigin,
    FILING_STATUSES,
    "The filing status the loss came from is not one this ledger knows. Choose single, married filing jointly, married filing separately, head of household or qualifying surviving spouse.",
  );
  out.carrySource = oneOf(
    fields.carrySource,
    CARRY_SOURCES,
    "A carryover comes either from last year's return in Crow or from figures typed in by hand.",
  );
  // Whose loss this is. The taxpayer's unless another owner is named, except that a loss
  // carried out of a joint return is the joint return's until it is attributed to one of
  // the spouses.
  out.owner = fields.owner === undefined || fields.owner === null || fields.owner === ""
    ? (fields.filingStatusAtOrigin === "mfj" ? "joint" : "taxpayer")
    : oneOf(
      fields.owner,
      OWNERS,
      "That owner is not one this ledger keeps. Choose taxpayer, spouse or joint.",
    );
  return out;
}

const NORMALIZERS = {
  accounts: normalizeAccount,
  lots: normalizeLot,
  dispositions: normalizeDisposition,
  transfers: normalizeTransfer,
  wash_links: normalizeWashLink,
  income_items: normalizeIncomeItem,
  carryovers: normalizeCarryover,
};

/** The table one kind of record lives in; another kind is refused in plain words. */
export function tableOf(kind) {
  const table = TABLE_OF[kind];
  if (!table) fail("This ledger has no such kind of record.");
  return table;
}

/**
 * The fields of one record, checked and filled in with the defaults. Anything the rules
 * above do not name is kept exactly as it came in (an importer's own columns, a review
 * note), so nothing a caller stored is silently dropped.
 *
 * Throws LedgerValidationError — with a message meant for the person reading it — when a
 * field is missing or not one of the values this ledger keeps.
 */
export function validateRecord(kind, fields = {}) {
  const normalize = NORMALIZERS[kind];
  if (!normalize) fail("This ledger has no such kind of record.");
  const given = fields && typeof fields === "object" ? fields : {};
  const out = { ...given };
  return normalize(given, out);
}

/**
 * The tax year a record belongs to, or null when it belongs to no single year (an account,
 * a lot). A carryover is stored for the year it is used in, so its year is required.
 */
export function taxYearOf(kind, fields = {}) {
  const given = fields && typeof fields === "object" ? fields : {};
  switch (kind) {
    case "dispositions":
      return yearOfDate(given.disposedAt);
    case "transfers":
      return yearOfDate(given.transferredAt);
    case "income_items":
      return yearOfDate(given.receivedAt);
    case "carryovers": {
      const year = Number(given.taxYear);
      if (!Number.isInteger(year) || year < 1900 || year > 2200) {
        fail("A carryover needs the tax year it is used in.");
      }
      return year;
    }
    case "wash_links": {
      if (given.taxYear === undefined || given.taxYear === null || given.taxYear === "") return null;
      const year = Number(given.taxYear);
      return Number.isInteger(year) ? year : null;
    }
    case "accounts":
    case "lots":
      return null;
    default:
      return fail("This ledger has no such kind of record.");
  }
}

function yearOfDate(value) {
  if (!isIsoDate(value)) return null;
  const year = Number(String(value).slice(0, 4));
  return Number.isInteger(year) ? year : null;
}