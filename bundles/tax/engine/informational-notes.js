/**
 * Crow Tax — the review notes that only inform. A row carrying one of these is not held
 * back from the form or from a wash sale; every other reason on a row blocks it. The list
 * is exact strings, defined once here, so the importer that writes a note and the engine
 * that lets it through can never drift apart.
 */

export const TIME_ZONE_REASON = "this happened within a day of New Year's Day in UTC; in your own time zone it may "
  + "fall on the other side of the tax year, so check the date before filing";

export const INFORMATIONAL_REASONS = Object.freeze([TIME_ZONE_REASON]);

/** Whether a reason is on the allowlist (an exact match, nothing looser). */
export const isInformationalReason = (reason) => INFORMATIONAL_REASONS.includes(reason);
