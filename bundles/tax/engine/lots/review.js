/**
 * Crow Tax — the plain-word statements that go beside a year's 8949 rows.
 *
 * Five things a person has to be told, in words a non-technical reader can follow:
 *
 *   - which accounts the cross-account wash-sale check looked at, and that purchases
 *     anywhere else were not looked at (including the closed accounts, which still hold
 *     the household's history, and the answer for a household with nothing recorded);
 *   - the answer to the digital-asset question on the return, and which sale, reward or
 *     lot made it a yes — a cash buy, a move between the household's own accounts and
 *     holding are not a yes, and neither is a sale in another year; a disposal whose asset
 *     class nobody recorded is a review rather than a no, and one yes settles it;
 *   - what the cross-account check left out: gift tax paid on a gift, options, and
 *     securities that are substantially identical but not the same asset;
 *   - the qualified dividends whose holding period inside the 121-day window around the
 *     ex-dividend date was too short;
 *   - the per-wallet digital-asset allocation: whether a Rev. Proc. 2024-28 allocation is
 *     recorded at all, the method, the date and the place when it is, and the
 *     books-and-records identification relief a specific or standing-order sale brings in;
 *     and the household-level flag for a household whose digital assets from before 2025
 *     sit in more than one account while none of them records an allocation (a review
 *     item, never a block).
 *
 * These functions read plain ledger records and hand back words and small objects: they
 * change no number and store nothing. A record marked `stale_source` is a copy of an old
 * form's own row and is ignored, exactly as everywhere else in the engine.
 */

import { addDays, daysBetween } from "./match.js";

/** The asset class a lot, an account or a sale has to carry to be a digital asset. */
const DIGITAL_ASSET = "digital_asset";
/** The income kinds that are a digital asset received rather than a dividend or interest. */
const DIGITAL_INCOME_KINDS = new Set(["staking", "reward", "airdrop", "mining"]);
/** The window either side of the ex-dividend date, both ends included: 121 days in all. */
const WINDOW_DAYS = 60;
/** The allocation method an account records when it recorded none. */
const UNSPECIFIED_METHOD = "unspecified";
/** The first day the digital-asset allocation rule covers: units held before it need one. */
const ALLOCATION_START = "2025-01-01";
/** The flag raised when a household's digital assets span accounts with no allocation. */
const ALLOCATION_MISSING_FLAG = "rev_proc_2024_28_allocation_missing";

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

/** The ledger's lists, from anything that was handed in. */
function shapeOf(ledger) {
  const data = ledger && typeof ledger === "object" ? ledger : {};
  return {
    accounts: liveRecords(data.accounts),
    lots: liveRecords(data.lots),
    dispositions: liveRecords(data.dispositions),
    transfers: liveRecords(data.transfers),
    incomeItems: liveRecords(data.incomeItems),
  };
}

/* --------------------------------------------------------------------- dates */

/** A calendar date the engine can count on, or null for anything else ("VARIOUS", a blank). */
function dayOf(value) {
  return addDays(value, 0);
}

/** The calendar year of a date, or null. */
function yearOf(value) {
  const day = dayOf(value);
  if (day === null) return null;
  return Number(day.slice(0, 4));
}

/** Whether a date falls in the year asked about; every dated record when no year was asked. */
function inYear(value, askedYear) {
  const year = yearOf(value);
  if (year === null) return false;
  return askedYear === null ? true : year === askedYear;
}

/** A readable label for an asset, or an empty string when the record named none. */
function assetLabel(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text;
}

/** " (XYZ)" beside a noun, or nothing when the record named no asset. */
function withAsset(value) {
  const label = assetLabel(value);
  return label === "" ? "" : ` (${label})`;
}

/** " of XYZ" after a noun, or nothing when the record named no asset. */
function ofAsset(value) {
  const label = assetLabel(value);
  return label === "" ? "" : ` of ${label}`;
}

/** A list of names as one readable phrase. */
function namesInWords(names) {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  const head = names.slice(0, -1).join(", ");
  return `${head} and ${names[names.length - 1]}`;
}

/* ------------------------------------------------------- the accounts looked at */

/** The name an account is written by, falling back to its id when it has none. */
function accountNameOf(account) {
  const name = typeof account?.name === "string" ? account.name.trim() : "";
  if (name !== "") return name;
  const id = idOf(account?.id);
  return id === null ? "an account with no name" : id;
}

/**
 * What the cross-account check did not settle, said the same way for a household with
 * recorded accounts and for one without: the gift rule and the substance of an instrument
 * are both outside what a purchase check can answer.
 */
const UNCHECKED_NOTE = "Two things were not settled here: the gift tax paid on a gift "
  + "(section 1015(d)) is not added to the gift's basis, and options, and securities that are "
  + "substantially identical but not the same asset, were not analysed.";

/**
 * Which accounts the cross-account wash-sale check looked at, in words — and, just as
 * plainly, that a purchase anywhere else was not looked at, and what the check left out. A
 * closed account is still part of the household's history, so it is named with the rest. A
 * household with nothing recorded has no list and no cross-account check to have made.
 */
export function unlistedAccountsStatement(ledger) {
  const { accounts } = shapeOf(ledger);
  if (accounts.length === 0) {
    return "No accounts are listed for this household, so no cross-account check was made: a purchase of the "
      + "same asset in an account nobody has recorded was not checked, and neither was a purchase made in an "
      + `account outside this household. ${UNCHECKED_NOTE}`;
  }
  const names = accounts.map(accountNameOf);
  return `The cross-account check looked at every account this household has recorded: ${namesInWords(names)}. `
    + "A closed account is part of the household's history, so it was looked at too, even if it is closed now. "
    + "A purchase of the same asset in any account not on that list was not checked, and neither was a purchase "
    + `made in an account outside this household. ${UNCHECKED_NOTE}`;
}

/* ------------------------------------------------------ the digital-asset question */

/**
 * What a disposition's units are, in one of three ways: "digital" when its own asset class
 * says so, or when a lot of that asset in the same account or anywhere in the household
 * does; "other" when it states another class, or when a lot of that asset records another
 * class; and "unknown" when nothing records one at all.
 */
function dispositionAssetKind(disposition, lots, digitalAssets) {
  const stated = typeof disposition.assetClass === "string" ? disposition.assetClass.trim() : "";
  if (stated !== "") return stated === DIGITAL_ASSET ? "digital" : "other";

  const asset = assetLabel(disposition.asset);
  if (asset === "") return "unknown";
  const account = idOf(disposition.accountId);
  const inAccount = lots.some((lot) => (
    assetLabel(lot.asset) === asset
    && String(lot.assetClass ?? "") === DIGITAL_ASSET
    && (account === null || idOf(lot.accountId) === account)
  ));
  if (inAccount || digitalAssets.has(asset)) return "digital";

  // A lot of the same asset that records any class settles what the units are; a lot that
  // records no class at all leaves it open.
  const classed = lots.some((lot) => (
    assetLabel(lot.asset) === asset && String(lot.assetClass ?? "").trim() !== ""
  ));
  return classed ? "other" : "unknown";
}

/**
 * Whether a disposition is a digital-asset disposal: its own asset class when it states
 * one, otherwise the class of the account's own lot for that asset, and otherwise the
 * class any lot of the household records for that asset.
 */
function isDigitalDisposition(disposition, lots, digitalAssets) {
  return dispositionAssetKind(disposition, lots, digitalAssets) === "digital";
}

/** One plain sentence for one digital-asset disposal. */
function disposalSentence(disposition) {
  const when = dayOf(disposition.disposedAt) ?? "a date not recorded";
  const type = typeof disposition.type === "string" ? disposition.type.trim() : "";
  switch (type) {
    case "crypto_to_crypto":
      return `A digital asset${withAsset(disposition.asset)} was swapped for another digital asset on ${when}.`;
    case "spend":
      return `A digital asset${withAsset(disposition.asset)} was spent on ${when}.`;
    case "fee_payment":
      return `A digital asset${withAsset(disposition.asset)} was used to pay a fee on ${when}.`;
    case "stablecoin_redemption":
      return `A stablecoin${withAsset(disposition.asset)} was redeemed on ${when}.`;
    default:
      return `A digital asset${withAsset(disposition.asset)} was sold on ${when}.`;
  }
}

/** One plain sentence for one disposal whose asset class nobody recorded. */
function unknownClassSentence(disposition) {
  const when = dayOf(disposition.disposedAt) ?? "a date not recorded";
  return `A disposal${ofAsset(disposition.asset)} on ${when} records no asset class, and no lot of that asset `
    + "records one either: whether it was a digital asset cannot be settled until the asset class is recorded.";
}

/** One plain sentence for one digital asset received as income. */
function incomeSentence(item, kind) {
  const label = kind === "staking" ? "staking reward" : kind === "mining" ? "mining reward" : kind;
  const article = /^[aeiou]/i.test(label) ? "An" : "A";
  const when = dayOf(item.receivedAt) ?? "a date not recorded";
  return `${article} ${label}${withAsset(item.asset)} was received on ${when}.`;
}

/** One plain sentence for one reward or airdrop lot that arrived in the year. */
function lotSentence(lot, kind) {
  const article = /^[aeiou]/i.test(kind) ? "An" : "A";
  const when = dayOf(lot.acquiredAt) ?? "a date not recorded";
  return `${article} ${kind} lot${ofAsset(lot.asset)} was acquired on ${when}.`;
}

/**
 * The answer to the digital-asset question on the return for one year: `{ answer, reasons }`
 * with `answer` "Yes", "No" or "Needs review", and the reason for each thing that made it
 * what it is.
 *
 * A sale, a swap, a spend, a fee paid with the asset or a stablecoin redeemed is a yes, and
 * so is a staking reward, a reward or an airdrop received — whether it arrives as income or
 * as a lot. A cash buy, a move between the household's own accounts and simply holding the
 * asset are not. A disposal whose asset class nobody recorded — nothing on the disposal, and
 * no lot of that asset anywhere in the household recording one — is a review rather than a
 * no, and one yes anywhere in the year settles the question as a yes. Only the year asked
 * about counts, and a stale copy of an old form's row is not a live figure.
 */
export function digitalAssetAnswer(ledger, year) {
  const { lots, dispositions, incomeItems } = shapeOf(ledger);
  const askedYear = num(year);

  const digitalAssets = new Set();
  for (const lot of lots) {
    if (String(lot.assetClass ?? "") !== DIGITAL_ASSET) continue;
    const asset = assetLabel(lot.asset);
    if (asset !== "") digitalAssets.add(asset);
  }

  const reasons = [];
  const unknownReasons = [];
  for (const disposition of dispositions) {
    if (!inYear(disposition.disposedAt, askedYear)) continue;
    const kind = dispositionAssetKind(disposition, lots, digitalAssets);
    if (kind === "digital") reasons.push(disposalSentence(disposition));
    else if (kind === "unknown") unknownReasons.push(unknownClassSentence(disposition));
  }

  for (const item of incomeItems) {
    if (!inYear(item.receivedAt, askedYear)) continue;
    const kind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "";
    if (!DIGITAL_INCOME_KINDS.has(kind)) continue;
    reasons.push(incomeSentence(item, kind));
  }

  for (const lot of lots) {
    if (String(lot.assetClass ?? "") !== DIGITAL_ASSET) continue;
    if (!inYear(lot.acquiredAt, askedYear)) continue;
    const kind = typeof lot.acquisitionType === "string" ? lot.acquisitionType.trim().toLowerCase() : "";
    if (kind !== "reward" && kind !== "airdrop") continue;
    reasons.push(lotSentence(lot, kind));
  }

  // One yes is enough to answer the question yes, whatever else the year holds; a year with
  // no yes and a disposal nobody can place asks for review instead of answering no.
  if (reasons.length > 0) return { answer: "Yes", reasons };
  if (unknownReasons.length > 0) return { answer: "Needs review", reasons: unknownReasons };
  const whichYear = askedYear === null ? "this year" : String(askedYear);
  return {
    answer: "No",
    reasons: [
      `Nothing recorded for ${whichYear} is a digital-asset transaction: buying a digital asset with cash, `
        + "moving units between the household's own accounts and holding them are not.",
    ],
  };
}

/* ------------------------------------------------------- qualified dividends */

/**
 * The days inside the window on which the position was held.
 *
 * The window runs 60 days before to 60 days after the ex-dividend date, both ends
 * included. A unit counts as held from the day after it was acquired through the day it was
 * disposed of: the acquisition day is not counted and the disposition day is. Events are
 * read from the ledger — lots acquired, dispositions, and transfers between the household's
 * own accounts — and each one takes effect on the day after it happened, so the position
 * for a day is the position at the start of it.
 *
 * This is a simplification: it asks whether the account held any units of the asset that
 * day, not how many units the dividend was paid on or whether those same units were the
 * ones held for the full window. It is used only to raise a flag for a person to look at,
 * and it never changes a figure.
 */
function daysHeldInWindow({ lots, dispositions, transfers, asset, accountId, start, end }) {
  const wantedAccount = idOf(accountId);
  const matchesAccount = (value) => wantedAccount === null || idOf(value) === wantedAccount;
  const matchesAsset = (value) => asset === "" || assetLabel(value) === asset;

  const deltasByDay = new Map();
  const addDelta = (day, units) => {
    if (day === null || units === null || units === 0) return;
    deltasByDay.set(day, (deltasByDay.get(day) ?? 0) + units);
  };

  for (const lot of lots) {
    if (!matchesAccount(lot.accountId) || !matchesAsset(lot.asset)) continue;
    addDelta(addDays(lot.acquiredAt, 1), num(lot.units));
  }
  for (const disposition of dispositions) {
    if (!matchesAccount(disposition.accountId) || !matchesAsset(disposition.asset)) continue;
    const units = num(disposition.units);
    addDelta(addDays(disposition.disposedAt, 1), units === null ? null : -units);
  }
  for (const transfer of transfers) {
    if (!matchesAsset(transfer.asset)) continue;
    const from = matchesAccount(transfer.fromAccountId);
    const to = matchesAccount(transfer.toAccountId);
    // A move inside the household nets to nothing when the whole household is the scope.
    if (!from && !to) continue;
    const units = num(transfer.units);
    const day = addDays(transfer.transferredAt, 1);
    if (from) addDelta(day, units === null ? null : -units);
    if (to) addDelta(day, units);
  }

  let position = 0;
  for (const [day, delta] of deltasByDay) {
    if (day <= start) position += delta;
  }

  const span = daysBetween(start, end);
  const windowDays = span === null ? 0 : span + 1;
  let daysHeld = 0;
  let day = start;
  while (day !== null && day <= end) {
    if (position > 0) daysHeld += 1;
    const next = addDays(day, 1);
    if (next === null) break;
    position += deltasByDay.get(next) ?? 0;
    day = next;
  }
  return { daysHeld, windowDays };
}

/** The flag for a qualified dividend whose window could not be worked out at all. */
function missingExDateFlag(item) {
  return {
    incomeItemId: item.id ?? null,
    accountId: item.accountId ?? null,
    asset: item.asset ?? null,
    exDividendDate: null,
    windowStart: null,
    windowEnd: null,
    daysHeld: null,
    message: "This dividend is marked qualified, but the ex-dividend date is not recorded, so the 121-day window "
      + "cannot be worked out: the date is needed before the holding period can be checked. It is flagged only; "
      + "no figure was changed.",
  };
}

/**
 * The qualified dividends whose holding period looks too short: a flag for each one whose
 * units were held 60 days or fewer inside the 121-day window around its ex-dividend date,
 * and a flag asking for the date when the income item records none.
 *
 * A dividend that is not marked qualified, another kind of income, and a dividend received
 * in another year are all left out. Every flag names the income item, the asset, the days
 * held (null when the date is missing) and the reason in words. The check only flags: no
 * figure is changed and nothing is withheld.
 */
export function qualifiedDividendFlags(ledger, year) {
  const { lots, dispositions, transfers, incomeItems } = shapeOf(ledger);
  const askedYear = num(year);
  const flags = [];

  for (const item of incomeItems) {
    const kind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "";
    if (kind !== "dividend") continue;
    if (item.qualified !== true) continue;
    if (!inYear(item.receivedAt, askedYear)) continue;

    const exDate = dayOf(item.exDividendDate);
    if (exDate === null) {
      flags.push(missingExDateFlag(item));
      continue;
    }

    const start = addDays(exDate, -WINDOW_DAYS);
    const end = addDays(exDate, WINDOW_DAYS);
    if (start === null || end === null) {
      flags.push(missingExDateFlag(item));
      continue;
    }

    const { daysHeld, windowDays } = daysHeldInWindow({
      lots,
      dispositions,
      transfers,
      asset: assetLabel(item.asset),
      accountId: idOf(item.accountId),
      start,
      end,
    });
    if (daysHeld > WINDOW_DAYS) continue;

    const of = ofAsset(item.asset);
    flags.push({
      incomeItemId: item.id ?? null,
      accountId: item.accountId ?? null,
      asset: item.asset ?? null,
      exDividendDate: exDate,
      windowStart: start,
      windowEnd: end,
      daysHeld,
      message: `This dividend is marked qualified, but the units${of} were held on only ${daysHeld} of the `
        + `${windowDays} days from ${start} to ${end} around the ex-dividend date ${exDate}: a qualified dividend `
        + `needs the units held more than ${WINDOW_DAYS} days in that window, so check this one. It is flagged `
        + "only; no figure was changed.",
    });
  }

  return flags;
}

/* -------------------------------------------------------- the wallet allocations */

/** "specific_unit" written as words: "specific unit". */
function methodWords(method) {
  return method.replace(/_/g, " ");
}

/** The identification methods this account's digital sales of the year used, without repeats. */
function idMethodsOf(accountId, dispositions, assets, askedYear) {
  const methods = new Set();
  for (const disposition of dispositions) {
    if (idOf(disposition.accountId) !== accountId) continue;
    if (!inYear(disposition.disposedAt, askedYear)) continue;
    const asset = assetLabel(disposition.asset);
    const stated = typeof disposition.assetClass === "string" ? disposition.assetClass.trim() : "";
    const digital = stated !== "" ? stated === DIGITAL_ASSET : assets.has(asset);
    if (!digital) continue;
    const method = typeof disposition.idMethod === "string" ? disposition.idMethod.trim() : "";
    // A sale that named no method came out of the lots first in, first out.
    methods.add(method === "" ? "fifo" : method);
  }
  return [...methods].sort();
}

/**
 * The per-wallet digital-asset allocation notes for one year: one entry per account that
 * holds digital assets, with the allocation it records and, when it records none, plain
 * words saying so.
 *
 * An entry carries `accountId`, `accountName`, `method` (the default `unspecified` when
 * none is recorded), `allocationDate`, `recordLocation`, the identification methods its
 * sales of the year used (`idMethods`), whether it needs review, and its notes. The notes
 * cite only the allocation rule and the identification relief: Rev. Proc. 2024-28 for the
 * method, the date and the place the allocation is written down, and Notice 2025-7 with
 * Notice 2026-20 for the books-and-records relief — for units identified specifically or by
 * a standing order, running from 2025-01-01 through 2026-12-31 — which matters only for a
 * wallet held at a broker: in a self-custody wallet the taxpayer's own records decide.
 */
export function allocationNotes(ledger, year) {
  const { accounts, lots, dispositions } = shapeOf(ledger);
  const askedYear = num(year);

  // The digital assets each wallet holds, from its own lots.
  const assetsByAccount = new Map();
  for (const lot of lots) {
    if (String(lot.assetClass ?? "") !== DIGITAL_ASSET) continue;
    const accountId = idOf(lot.accountId);
    if (accountId === null) continue;
    if (!assetsByAccount.has(accountId)) assetsByAccount.set(accountId, new Set());
    const asset = assetLabel(lot.asset);
    if (asset !== "") assetsByAccount.get(accountId).add(asset);
  }

  const accountById = new Map();
  for (const account of accounts) {
    const id = idOf(account.id);
    if (id !== null && !accountById.has(id)) accountById.set(id, account);
  }

  const entries = [];
  for (const [accountId, assets] of assetsByAccount) {
    const account = accountById.get(accountId) ?? null;
    const recorded = typeof account?.revProc202428Method === "string" ? account.revProc202428Method.trim() : "";
    const method = recorded === "" ? UNSPECIFIED_METHOD : recorded;
    const allocationDate = dayOf(account?.allocationDate) ?? null;
    const location = typeof account?.allocationRecordLocation === "string" ? account.allocationRecordLocation.trim() : "";
    const recordLocation = location === "" ? null : location;
    const idMethods = idMethodsOf(accountId, dispositions, assets, askedYear);

    const accountName = account === null ? accountId : accountNameOf(account);

    const notes = [];
    if (method === UNSPECIFIED_METHOD) {
      notes.push("No Rev. Proc. 2024-28 allocation is recorded for this wallet: nothing says how the units of each "
        + "digital asset this wallet held before 2025 are allocated, so its lots are taken first in, first out.");
      notes.push("Rev. Proc. 2024-28 lets a wallet record how its digital assets are allocated: the method, "
        + "the date the allocation was made, and where it is written down. Until it is recorded, nothing else "
        + "here can say which units a sale came out of.");
    } else {
      notes.push(`This wallet records its Rev. Proc. 2024-28 allocation: method ${methodWords(method)}, `
        + `made on ${allocationDate ?? "a date not recorded"}, written down at ${recordLocation ?? "a place not recorded"}.`);
    }
    if (idMethods.length > 0) {
      notes.push(`The identification method${idMethods.length > 1 ? "s" : ""} this year's digital sales used: `
        + `${idMethods.join(", ")}.`);
    }
    notes.push("Notice 2025-7 gives books-and-records identification relief for units identified by a standing "
      + "order as well as for units identified specifically, and Notice 2026-20 extends that relief: it runs "
      + "from 2025-01-01 through 2026-12-31. The relief matters only for a wallet held at a broker, whose records "
      + "are what identify the units; in a self-custody wallet the taxpayer's own records are what decide which "
      + "units a sale came out of.");

    entries.push({
      accountId,
      accountName,
      method,
      allocationDate,
      recordLocation,
      idMethods,
      needsReview: method === UNSPECIFIED_METHOD,
      notes,
    });
  }

  entries.sort((a, b) => (a.accountId === b.accountId ? 0 : a.accountId < b.accountId ? -1 : 1));
  return entries;
}

/**
 * The household-level allocation flag for one year: one entry when more than one account
 * holds digital assets from before 2025, a digital asset of the household was disposed of
 * before 2025, and none of those accounts records a Rev. Proc. 2024-28 allocation.
 *
 * The allocation is what says which units each account held when the rule started; with
 * digital assets in several accounts and no allocation written down, nothing in these
 * records can settle which units a sale came out of. One account recording an allocation
 * settles it for the household, and an account of its own, a single wallet, or a household
 * whose first digital disposal is in 2025 or later raises nothing. It is a review item
 * only: nothing is withheld and no figure is changed, so the entry carries no `blocking`.
 */
export function allocationFlags(ledger, year) {
  const { lots, dispositions } = shapeOf(ledger);
  const entries = allocationNotes(ledger, year);
  if (entries.length < 2) return [];
  if (entries.some((entry) => entry.method !== UNSPECIFIED_METHOD)) return [];

  // The accounts holding digital assets from before the rule started: those are the ones
  // an allocation has to cover, and the ones the flag is about.
  const holdersOfOldUnits = new Set();
  for (const lot of lots) {
    if (String(lot.assetClass ?? "") !== DIGITAL_ASSET) continue;
    const day = dayOf(lot.acquiredAt);
    if (day === null || day >= ALLOCATION_START) continue;
    const accountId = idOf(lot.accountId);
    if (accountId !== null) holdersOfOldUnits.add(accountId);
  }
  const holders = entries.filter((entry) => holdersOfOldUnits.has(entry.accountId));
  if (holders.length < 2) return [];

  // What makes the allocation matter: a digital asset sold before the rule started.
  const digitalAssets = new Set();
  for (const lot of lots) {
    if (String(lot.assetClass ?? "") !== DIGITAL_ASSET) continue;
    const asset = assetLabel(lot.asset);
    if (asset !== "") digitalAssets.add(asset);
  }
  const soldBeforeTheRule = dispositions.some((disposition) => {
    const day = dayOf(disposition.disposedAt);
    if (day === null || day >= ALLOCATION_START) return false;
    return isDigitalDisposition(disposition, lots, digitalAssets);
  });
  if (!soldBeforeTheRule) return [];

  const names = holders.map((entry) => entry.accountName);
  return [{
    type: ALLOCATION_MISSING_FLAG,
    accountIds: holders.map((entry) => entry.accountId),
    needsReview: true,
    message: `More than one account here holds digital assets from before 2025 (${namesInWords(names)}), and none `
      + "of them records a Rev. Proc. 2024-28 allocation: nothing says how the units of each digital asset were "
      + "allocated between those accounts when the rule started, so which units a sale came out of cannot be "
      + "settled from these records. It is flagged for review only; no figure was changed.",
  }];
}