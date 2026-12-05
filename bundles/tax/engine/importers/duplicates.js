/**
 * Crow Tax — whether two ledger records are likely the same event seen twice, for example the
 * Coinbase engine's fill and the history's "Advanced Trade" row of one trade, or one period
 * exported in two history layouts. Pure: two records in, a yes or no out.
 *
 * Two records are likely the same when they are the same kind and have the same account,
 * asset and date, units within a small tolerance, and an amount (cost, proceeds or income
 * value) within a small tolerance. An amount missing on either side does not rule a match
 * out: a purchase with no cost still sits on top of the one that has it, so it goes to
 * review instead of being added twice. An income item has no units of its own, so the caller
 * hands in the units of the lot it came with, and those must agree too; a lot's way of being
 * acquired (a buy, a reward) and an income item's kind must agree when both name one.
 */

const DATE_FIELD = { lots: "acquiredAt", dispositions: "disposedAt", income_items: "receivedAt" };
const AMOUNT_FIELD = { lots: "cost", dispositions: "proceeds", income_items: "amount" };

/** Units tolerance: one part in a million, and never less than 1e-8. */
const unitsClose = (a, b) => Math.abs(a - b) <= Math.max(1e-8, 1e-6 * Math.max(Math.abs(a), Math.abs(b)));
/** Money tolerance: five cents, or a tenth of a percent when that is more. */
const moneyClose = (a, b) => Math.abs(a - b) <= Math.max(0.05, 0.001 * Math.max(Math.abs(a), Math.abs(b)));

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

const BROKER_FORMS = new Set(["1099-B", "1099-DA"]);
const isBrokerRow = (record) => BROKER_FORMS.has(record.reportedForm) && record.isSummary !== true;
const isUnreportedRow = (record) => (record.reportedForm ?? "none") === "none";
const dayNumber = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(String(iso)) ? Date.parse(`${iso}T00:00:00Z`) / 86400000 : null);

/**
 * A broker's own sale day against a CSV's UTC day can differ by one day (a late-evening sale in
 * a time zone behind UTC). Only that pairing, a form's row against a row no form reported, gets
 * the one-day leeway; two days apart are two sales.
 */
function oneDayApart(a, b) {
  if (!((isBrokerRow(a) && isUnreportedRow(b)) || (isBrokerRow(b) && isUnreportedRow(a)))) return false;
  const x = dayNumber(a.disposedAt);
  const y = dayNumber(b.disposedAt);
  return x !== null && y !== null && Math.abs(x - y) === 1;
}

/** Whether `incoming` (an importer's record) is likely the same event as `stored`. */
export const isBrokerFormRecord = isBrokerRow;
export const isUnreportedRecord = isUnreportedRow;

export function duplicateOf(kind, incoming, stored, { incomingUnits = null, storedUnits = null, exactDate = false } = {}) {
  const dateField = DATE_FIELD[kind];
  const amountField = AMOUNT_FIELD[kind];
  if (!dateField) return false;
  if (String(incoming.accountId) !== String(stored.accountId)) return false;
  if (String(incoming.asset ?? "").toUpperCase() !== String(stored.asset ?? "").toUpperCase()) return false;
  if (incoming[dateField] !== stored[dateField] && !(!exactDate && kind === "dispositions" && oneDayApart(incoming, stored))) return false;
  if (kind !== "income_items") {
    if (!isNumber(incoming.units) || !isNumber(stored.units) || !unitsClose(incoming.units, stored.units)) return false;
  }
  if (kind === "income_items") {
    if (incoming.kind && stored.kind && incoming.kind !== stored.kind) return false;
    if (isNumber(incomingUnits) && isNumber(storedUnits) && !unitsClose(incomingUnits, storedUnits)) return false;
  }
  if (kind === "lots" && incoming.acquisitionType && stored.acquisitionType
    && incoming.acquisitionType !== stored.acquisitionType) return false;
  if (isNumber(incoming[amountField]) && isNumber(stored[amountField])) {
    return moneyClose(incoming[amountField], stored[amountField]);
  }
  return true;
}

/** The trade a record belongs to: its source row id without the leg suffix. */
export function tradeKeyOf(record) {
  return `${record.source}|${String(record.sourceRowId).replace(/:(lot|disp|quote|in-lot|income)$/, "")}`;
}

/** A history row with no ID of its own is keyed by a hash of its text (see coinbase-history.js). */
const hasHashedId = (record) => /^h-[0-9a-f]{16}-\d+(:|$)/.test(String(record.sourceRowId));

/**
 * Whether a stored record from the SAME source is a real second event beside
 * `incoming`, never a copy: two different native IDs are two events. A source's own
 * re-reads are matched by row key, earlier. A hash key comes from the raw cell text, so the
 * same trade formatted differently in two exports gets a new key; any pair with a
 * hash-keyed side goes through the tolerance check and is held, never dropped.
 */
export function isSameSourceRepeat(kind, incoming, stored) {
  return incoming.source === stored.source && !hasHashedId(incoming) && !hasHashedId(stored);
}
