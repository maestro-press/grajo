/**
 * The approved API sentences for a private map layer, in one key-free module.
 *
 * They are read by the JSON API (`servers/gateway/routes/reports-api.js` `FIXED_TEXT`) and by the owner CLI
 * (`scripts/cli/report-private-release.mjs`), so a code word and its sentence cannot drift between the two.
 * Everything here is VERBATIM owner-approved wording: do not edit without the owner's own words.
 */

/** `private_layer_choice`: what a surface that would take a private layer outside Crow answers first. */
export const PRIVATE_LAYER_CHOICE_TEXT =
  "This report shows private map layers. Choose where they may go, or change who gets the report.";

/** `release_ledger_unusable`: the host ledger cannot be read, so nothing is covered. */
export const RELEASE_LEDGER_UNUSABLE_TEXT =
  "The list of allowed private layers can't be read, so nothing was allowed. Restore it from your backups.";

/** `release_ledger_full`: the host ledger is full, so nothing was allowed. */
export const RELEASE_LEDGER_FULL_TEXT =
  "The list of allowed private layers is full, so nothing was allowed. Withdraw some entries first.";

/** `content_changed` (plan string 9): what was shown moved before the owner answered. */
export const CONTENT_CHANGED_TEXT =
  "This report changed after you opened this, so nothing was allowed. Look again and choose.";