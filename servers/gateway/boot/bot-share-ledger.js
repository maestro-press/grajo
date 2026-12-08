/**
 * Pre-listen boot for the owner SHARE LEDGER (`secrets/bot-shares.json`).
 *
 * NOTHING IS ADOPTED HERE. A live `project_bot_shares` row that exists before this release could
 * have been written by a contained bot (crow.db is bot-writable) and nothing about the row says
 * who wrote it, so the first run only:
 *   - creates the ledger, EMPTY, when there is none (0600 in the secrets dir);
 *   - records the era as "converted" (from then on the ledger decides: a row with no entry grants
 *     nothing);
 *   - says how many live rows are now waiting, in one line, for the owner to approve them
 *     (`scripts/cli/bot-shares.mjs`, a later round — no bell yet).
 *
 * IDEMPOTENT: once the era says "converted" nothing happens. NEVER TAKES THE GATEWAY DOWN: a
 * failure logs one line and leaves the era not-yet-converted ("failed"), which is HELD — no share
 * is read at all — until a boot completes.
 *
 * Importing this module also installs the ledger into the import-free seam
 * (`servers/shared/bot-share-seam.js`), which is how the gateway's own readers and writers reach it.
 */
import {
  botShareLedgerPath, createBotShareLedger, readBotShareEraState, writeBotShareEraState,
} from "../../shared/bot-share-ledger.js";

export const SHARE_LEDGER_BOOT_LOG = "[bot-shares]";

const reasonOf = (err) => String((err && (err.code || err.message)) || err || "failed").slice(0, 120);

/**
 * @param {{db: object}} o
 * @returns {Promise<{state: string, held: number, reason?: string}>} never throws for an expected
 *   failure; `state` is the era the record now holds.
 */
export async function runBotShareLedgerBoot({ db } = {}) {
  if (!db) throw new TypeError("runBotShareLedgerBoot needs a crow.db client");
  const era = readBotShareEraState().state;
  if (era === "converted") return { state: "converted", held: 0 };

  let live = 0;
  try {
    const r = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM project_bot_shares WHERE revoked_at IS NULL",
      args: [],
    });
    live = Number(r?.rows?.[0]?.n) || 0;
  } catch (err) {
    if (!/no such table/i.test(String((err && err.message) || ""))) {
      console.error(`${SHARE_LEDGER_BOOT_LOG} the boot could not read the share rows (${reasonOf(err)}); no project shares apply.`);
      try { writeBotShareEraState("failed", { reason: reasonOf(err) }); } catch { /* logged above */ }
      return { state: "failed", held: 0, reason: reasonOf(err) };
    }
  }

  try {
    createBotShareLedger();
  } catch (err) {
    console.error(`${SHARE_LEDGER_BOOT_LOG} the ledger ${botShareLedgerPath()} could not be created (${reasonOf(err)}); no project shares apply.`);
    try { writeBotShareEraState("failed", { reason: reasonOf(err) }); } catch { /* logged above */ }
    return { state: "failed", held: live, reason: reasonOf(err) };
  }

  try {
    writeBotShareEraState("converted", { reason: `${live} share(s) held for approval` });
  } catch (err) {
    console.error(`${SHARE_LEDGER_BOOT_LOG} the era could not be recorded (${reasonOf(err)}); no project shares apply.`);
    return { state: "failed", held: live, reason: reasonOf(err) };
  }

  if (live) console.log(`${SHARE_LEDGER_BOOT_LOG} ${live} project share(s) held until the owner approves them`);
  return { state: "converted", held: live };
}