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

/**
 * ISO date after which an `invite_accepted` that names no `i1.` invite id is
 * refused, or null to keep accepting those indefinitely.
 *
 * It exists for the transition: an invite minted before invite ids shipped is
 * still outstanding for up to 24 h, and the acceptor retries its acceptance for
 * about 60 h after that. Past the date, every acceptance must answer an invite
 * this person's Crows issued.
 */
export const LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER = "2026-12-12T00:00:00Z";

/**
 * True while an acceptance that carries no `i1.` invite id may still be handled.
 * Same rule (and the same fail-closed answer for an unusable date) as
 * legacyUnsignedInviteAllowed above.
 *
 * @param {number} [now] - epoch ms for the comparison
 * @param {string|null} [refusedAfter] - ISO cutoff; null keeps the window open
 * @returns {boolean}
 */
export function legacyInviteAcceptanceAllowed(now = Date.now(), refusedAfter = LEGACY_INVITE_ACCEPTANCE_REFUSED_AFTER) {
  if (refusedAfter === null || refusedAfter === undefined) return true;
  const cutoff = Date.parse(refusedAfter);
  return now <= cutoff; // NaN cutoff → false
}