/**
 * Crow Sharing — invite compatibility window.
 *
 * Invite codes generated before signed invites carry no `sv` field: their
 * third part is an HMAC keyed with the sender's private key, which a recipient
 * cannot check. A signed invite replaces it with an ed25519 signature. This
 * module holds the one date that retires the unsigned form.
 *
 * `null` means unsigned invites are still accepted. When a date is set, an
 * unsigned invite is accepted only while `now` is at or before it; after that
 * a recipient refuses it.
 */

/** ISO date after which unsigned (legacy) invites are refused, or null. */
export const LEGACY_UNSIGNED_INVITES_REFUSED_AFTER = null;

/**
 * True while an unsigned invite may still be accepted.
 *
 * @param {number} [now] - epoch ms for the comparison
 * @param {string|null} [refusedAfter] - ISO cutoff; null keeps the window open
 * @returns {boolean} false once the cutoff has passed, and for a cutoff that
 *   does not parse (an unusable date is treated as closed)
 */
export function legacyUnsignedInviteAllowed(now = Date.now(), refusedAfter = LEGACY_UNSIGNED_INVITES_REFUSED_AFTER) {
  if (refusedAfter === null || refusedAfter === undefined) return true;
  const cutoff = Date.parse(refusedAfter);
  return now <= cutoff; // NaN cutoff → false
}