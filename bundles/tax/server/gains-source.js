/**
 * Crow Tax — which side a year's capital gains come from.
 *
 * A household's ledger and a return's own capital-gain entries can both carry gains for the
 * same year. Which of them the year's figures are is the person's own answer, and it is
 * stored on the return as `capitalGainsSource`: "ledger" for the imported transactions,
 * "manual" for the entries typed in on the return.
 *
 * The choice is written the way every other change to a return is: the sealed `data` column
 * is opened under the label of its own row, the field set, and sealed back. The stored
 * result is cleared in the same write — it was worked out from the side that was not chosen
 * (or from both), so nothing about it can be called current until the return is calculated
 * again.
 *
 * A return that is not there, that was purged, or that is marked filed is refused in plain
 * words, and a value that is neither of the two choices is refused before anything is read.
 */

import {
  aadFor, nextReturnStatusVersion, openJson, readVerifiedReturn, recordReturnStatusVersion,
  requireStatusWrite, returnStatusMac, returnStatusVersionOf, sealJson,
} from "./at-rest.js";
import { FILED_MESSAGE } from "./filing.js";

/** The two answers a return may carry. */
const SOURCES = ["ledger", "manual"];

const CHOICE_MESSAGE =
  "That is not one of the two choices: say \"ledger\" for the household's imported transactions, "
  + "or \"manual\" for the entries typed in on the return. Nothing was changed.";

/**
 * Store which side one return's capital gains come from, and clear the result stored before
 * the choice. `{ ok: true, source }`, or `{ ok: false, message }` with the reason in plain
 * words — never a thrown ciphertext error.
 */
export async function setCapitalGainsSource(db, keyring, { returnId, source } = {}) {
  const id = String(returnId ?? "").trim();
  if (id === "") {
    return { ok: false, message: "No return was named, so nothing was changed." };
  }

  const chosen = typeof source === "string" ? source.trim() : source;
  if (!SOURCES.includes(chosen)) {
    return { ok: false, message: CHOICE_MESSAGE };
  }

  const verified = await readVerifiedReturn(db, keyring, id, ["data"]);
  if (!verified) {
    return { ok: false, message: `Return ${id} was not found, so nothing was changed.` };
  }

  // The status and the household are read through their own seal: a filed return whose status
  // was edited by hand is refused here rather than changed, and the household the new seal is
  // written under is the one the seal it was read from holds.
  const status = verified.status;
  if (status === "purged") {
    return { ok: false, message: `Return ${id} was purged, so nothing was changed.` };
  }
  if (status === "filed") {
    return { ok: false, message: FILED_MESSAGE };
  }

  const dataAad = aadFor("tax_returns", "data", id);
  const saved = await openJson(keyring, verified.row.data, dataAad);
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
    return { ok: false, message: `Return ${id} has no saved return to change, so nothing was changed.` };
  }

  const next = { ...saved, capitalGainsSource: chosen };
  const household = verified.householdId;
  const previousVersion = returnStatusVersionOf(verified.row);
  const version = nextReturnStatusVersion(keyring, id, previousVersion);
  // The whole row is written under a compare-and-swap on the version it was read at: a save that
  // landed in the meantime wins, and this one writes nothing (rather than leaving the protection
  // record's anchor ahead of the row it would have written).
  const written = await db.execute({
    sql: `UPDATE tax_returns
             SET data = ?, result = NULL, status = 'draft', status_mac = ?, status_v = ?, updated_at = datetime('now')
           WHERE id = ? AND status_v = ?`,
    args: [await sealJson(keyring, next, dataAad), returnStatusMac(keyring, id, "draft", household, version), version, id, previousVersion],
  });
  requireStatusWrite(written);
  recordReturnStatusVersion(keyring, id, version);

  return { ok: true, source: chosen };
}