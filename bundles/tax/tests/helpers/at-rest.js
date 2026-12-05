/**
 * Crow Tax — read a stored row the way the tax server reads it.
 *
 * `tax_returns.data`, `tax_returns.result` and `tax_documents.extracted_data` are
 * sealed with the bundle key, bound to the record they belong to by its
 * associated-data label. Rows written by older releases are the legacy
 * per-record format, so a reader goes through getKeyring + openJson, which takes
 * both. Tests never need to know which format a row is in.
 */

import { aadFor, getKeyring, openJson } from "../../server/at-rest.js";

function keysFromEnv(overrides = {}) {
  return {
    key: overrides.key ?? process.env.CROW_TAX_ENCRYPTION_KEY,
    previous: overrides.previous ?? process.env.CROW_TAX_ENCRYPTION_KEY_PREVIOUS ?? "",
  };
}

/** The parsed `data` JSON of one return. */
export async function readStoredReturn(db, id, keys = {}) {
  const row = await db.execute({ sql: "SELECT data FROM tax_returns WHERE id = ?", args: [id] });
  if (row.rows.length === 0) throw new Error(`no tax_returns row for ${id}`);
  const keyring = await getKeyring(db, keysFromEnv(keys));
  return openJson(keyring, row.rows[0].data, aadFor("tax_returns", "data", id));
}

/** The parsed `result` JSON of one return (`null` before a calculation). */
export async function readStoredResult(db, id, keys = {}) {
  const row = await db.execute({ sql: "SELECT result FROM tax_returns WHERE id = ?", args: [id] });
  if (row.rows.length === 0) throw new Error(`no tax_returns row for ${id}`);
  const keyring = await getKeyring(db, keysFromEnv(keys));
  return openJson(keyring, row.rows[0].result, aadFor("tax_returns", "result", id));
}