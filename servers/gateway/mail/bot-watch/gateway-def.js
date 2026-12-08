/**
 * #61 PR 1: a bot definition's mail gateways. The shape Bot Builder will write (PR 3):
 *   { type: "mail", accountId: "<mail_accounts.id>", address: "<the address mail to the bot is sent to>",
 *     allowlist: ["<sender>", ...], authservId?: "<the receiving provider's authserv-id>" }
 * `address` is a full address (a +alias works); `allowlist` is the senders whose mail the bot may see.
 * An EMPTY allowlist is valid and refuses everyone (fail closed, the old Gmail gateway's rule). Every
 * address is lower-cased and an allowlist is de-duplicated. A malformed entry is reported in `invalid`
 * with its index and a code, never half-used. Pure; no I/O.
 */

export const MAIL_GATEWAY_TYPE = "mail";

const MAX_ADDRESS = 254;
const MAX_ACCOUNT_ID = 128;
const MAX_ALLOWLIST = 200;
/** RFC 8601 authserv-id: the receiving provider's name for itself (a host name in practice). */
const AUTHSERV_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const ADDRESS_RE = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[^\s@<>"(),;:\\[\]]+$/;

/** One address, lower-cased, or null when it is not a plain address. */
export function normalAddress(value) {
  if (typeof value !== "string") return null;
  const a = value.trim().toLowerCase();
  return a.length <= MAX_ADDRESS && ADDRESS_RE.test(a) ? a : null;
}

/**
 * @param {object|null} definition the parsed `pi_bot_defs.definition`
 * @returns {{gateways: Array<{accountId: string, address: string, allowlist: string[]}>,
 *            invalid: Array<{index: number, reason: string}>}}
 */
export function mailGatewaysOf(definition) {
  const out = { gateways: [], invalid: [] };
  const list = definition && typeof definition === "object" ? definition.gateways : null;
  if (!Array.isArray(list)) return out;
  list.forEach((g, index) => {
    if (!g || typeof g !== "object" || g.type !== MAIL_GATEWAY_TYPE) return;
    const accountId = typeof g.accountId === "string" ? g.accountId.trim() : "";
    if (!accountId || accountId.length > MAX_ACCOUNT_ID) return void out.invalid.push({ index, reason: "bad_account" });
    const address = normalAddress(g.address);
    if (!address) return void out.invalid.push({ index, reason: "bad_address" });
    if (!Array.isArray(g.allowlist) || g.allowlist.length > MAX_ALLOWLIST) return void out.invalid.push({ index, reason: "bad_allowlist" });
    const allow = g.allowlist.map(normalAddress);
    if (allow.some((a) => a == null)) return void out.invalid.push({ index, reason: "bad_allowlist" });
    // #61 PR 2: the receiving provider's authserv-id, whose Authentication-Results the reply door
    // trusts (held-verify.js). Optional here; absent, the door refuses every reply (auth_unconfigured).
    let authservId;
    if (g.authservId !== undefined) {
      authservId = typeof g.authservId === "string" ? g.authservId.trim().toLowerCase() : "";
      if (!AUTHSERV_RE.test(authservId)) return void out.invalid.push({ index, reason: "bad_authserv_id" });
    }
    out.gateways.push({ accountId, address, allowlist: [...new Set(allow)], ...(authservId ? { authservId } : {}) });
  });
  return out;
}
