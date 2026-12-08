// Tests that seed project_bot_shares rows directly (or call grantShare/revokeShare) run in a home
// that predates the owner share ledger: the host-side era record says "pre-era", so the rows decide
// exactly as they did before the ledger existed.
//
// Importing the ledger here also INSTALLS it into the import-free seam, which the gateway and the
// bot host do — without that, a share write in this process is refused (an owner action is never
// taken by a process that has no ledger).
//
// Same shape as tests/helpers/bot-def-pre-era.mjs; tests ABOUT the ledger
// (tests/bot-share-ledger.test.js) make their own setup and never use this.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "../../servers/shared/bot-share-ledger.js";

export function markBotSharePreEra(crowHome = process.env.CROW_HOME) {
  if (!crowHome) throw new Error("markBotSharePreEra needs a CROW_HOME");
  const secrets = join(crowHome, "secrets");
  mkdirSync(secrets, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(secrets, "bot-share-era.json"),
    JSON.stringify({ v: 1, state: "pre-era", at: new Date().toISOString() }) + "\n",
    { mode: 0o600 },
  );
}