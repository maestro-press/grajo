/**
 * Crow Tax — a scratch instance home for a test file that does not set one.
 *
 * The bundle keeps the state it needs outside its database under `CROW_HOME` (the secrets
 * folder beside `tax-output` and `tax-documents`). Import this at the top of a test file that
 * opens a keyring without naming a home, so a run never writes into the real `~/.crow`.
 * A test file that sets `CROW_HOME` itself is left exactly as it is.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.CROW_HOME) {
  const home = mkdtempSync(join(tmpdir(), "crow-tax-era-home-"));
  process.env.CROW_HOME = home;
  process.on("exit", () => {
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  });
}