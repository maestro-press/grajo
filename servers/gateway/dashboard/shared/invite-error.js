/**
 * Dashboards — the one invite refusal that has approved copy.
 *
 * `INVITE_SIGNATURE_INVALID` (servers/sharing/identity.js) is the single
 * refusal for an invite whose signature is absent or does not verify. The
 * sharing tool wraps it ("Failed to accept invite: …", "Failed to accept
 * short invite: …"), so the match is a substring; the plain constant matches
 * too. Every other invite error is handed back exactly as it arrived.
 */

import { INVITE_SIGNATURE_INVALID } from "../../../sharing/identity.js";
import { t } from "./i18n.js";

/**
 * @param {string} text - the invite error a panel is about to show
 * @param {string} [lang="en"] - the request's language
 * @returns {string}
 */
export function inviteErrorText(text, lang = "en") {
  if (typeof text === "string" && text.includes(INVITE_SIGNATURE_INVALID)) {
    return t("contacts.inviteSignatureInvalid", lang);
  }
  return text;
}