/**
 * The card's "new recipient" hint (spec §12.3 item 4): which addresses in a staged draft the
 * operator has never written to.
 *
 * An address counts as KNOWN only when Gmail's `in:sent to:<addr>` search finds a message (the
 * draft's own account, one result). The `contacts` table is NOT consulted: it lives in crow.db,
 * which a contained bot can write, so a bot could otherwise add the very address it wants hidden.
 * Everything else is a new recipient.
 *
 * It is a quiet hint, never a gate. The two "no answer" cases are kept apart, because the caller
 * caches one and retries the other:
 *   - `[]`  a real answer: every address is known, nothing is new. Cached as `"[]"` on the row.
 *   - a non-empty list of the new addresses. Cached the same way.
 *   - `null`  the answer cannot be told (no client, a failed search). Nothing is written, so the
 *     next read asks again. Caching it would freeze a Gmail outage into "no new recipients".
 *
 * No address is ever logged: this module writes nothing anywhere.
 */
import { parseAddressList } from "./canonical.js";

/** One Gmail search per address, so a 40-recipient draft cannot become 40 queries on every read. */
export const NEW_RECIPIENT_MAX = 20;

/**
 * The addresses in `snapshot` that are new (lower-cased, sorted), `[]` when none is new, or `null`
 * when that cannot be told. `gmail` is a Gmail client (gmail-client.js's `createGmailClient`);
 * without one there is nothing to ask, so the answer is "cannot tell".
 *
 * @returns {Promise<string[]|null>}
 */
export async function newRecipients(db, snapshot, { gmail = null } = {}) {
  if (!gmail || typeof gmail.hasSentTo !== "function") return null;
  const all = [...new Set([
    ...parseAddressList(snapshot?.to),
    ...parseAddressList(snapshot?.cc),
    ...parseAddressList(snapshot?.bcc),
  ])].sort();
  const addresses = all.slice(0, NEW_RECIPIENT_MAX);
  // Past the cap nothing is searched, so nothing there is known: every such address is flagged
  // new. Counting them as known would let a draft padded with known addresses that sort first hide
  // the one recipient that matters.
  const beyond = all.slice(NEW_RECIPIENT_MAX);

  const out = [];
  for (const address of addresses) {
    let written;
    try {
      written = await gmail.hasSentTo(address);
    } catch {
      // A failed search (auth, rate, network) is "cannot tell": answer with no hint at all rather
      // than mark half the list "new" because Gmail was busy.
      return null;
    }
    if (!written) out.push(address);
  }
  return [...out, ...beyond].sort();
}
