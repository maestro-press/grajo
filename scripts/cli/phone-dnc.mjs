#!/usr/bin/env node
/**
 * The Phone do-not-call list (owner only). The list that counts lives in the owner-approval ledger
 * (<CROW_HOME>/secrets/phone-approval-generations.json, outside crow.db; see
 * servers/shared/phone-approval-seal.js). When a business asks not to be called again and the list
 * has no room, the ledger marks it FULL and every dial is refused until the owner acts here.
 *
 *   node scripts/cli/phone-dnc.mjs status            how many numbers, the limit, and the full mark
 *   node scripts/cli/phone-dnc.mjs check <number>    is this number on the list
 *   node scripts/cli/phone-dnc.mjs remove <number>   take one number off (makes room)
 *   node scripts/cli/phone-dnc.mjs clear-full        clear the full mark (every number stays listed)
 *
 * Numbers are stored only as keyed hashes, so the list cannot be printed; check a number instead.
 * Run it as the user the gateway runs as (the ledger is 0600 in the 0700 secrets directory).
 */
import { createPhoneApprovals } from "../../servers/shared/phone-approval-seal.js";
import { normalizeNumber } from "../../bundles/phone/server/plan.js";

const [cmd, arg] = process.argv.slice(2);
const approvals = createPhoneApprovals();

function num(raw) {
  try { return normalizeNumber(raw); }
  catch (e) { console.error(`not a valid number: ${e.message}`); process.exit(2); }
}

try {
  if (cmd === "status") {
    const s = approvals.suppressionStatus();
    console.log(`numbers on the list: ${s.count} of ${s.max}${s.full ? "\nFULL: calls are refused until a number is removed or the mark is cleared" : ""}`);
  } else if (cmd === "check" && arg) {
    console.log(approvals.isSuppressed(num(arg)) ? "on the list" : "not on the list");
  } else if (cmd === "remove" && arg) {
    console.log(approvals.removeSuppressed(num(arg)) ? "removed" : "that number was not on the list");
  } else if (cmd === "clear-full") {
    approvals.clearSuppressionFull();
    console.log("the full mark is cleared; every number stays on the list");
  } else {
    console.error("usage: phone-dnc.mjs status | check <number> | remove <number> | clear-full");
    process.exit(2);
  }
} catch (e) {
  console.error(`phone do-not-call list: ${e.message}`);
  process.exit(1);
}
