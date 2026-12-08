/**
 * The bot-SHARE ledger seam: the import-free way bot-loadable code reaches the owner share ledger
 * (`servers/shared/bot-share-ledger.js`, host-only: it reads `<CROW_HOME>/secrets/`).
 *
 * A share decides file roots at spawn, the MCP mounts a bot may call and the remote-proxy blocks,
 * so its AUTHORITY lives in the owner's ledger file, not in the bot-writable `project_bot_shares`
 * table. The readers and writers of that authority live in code the seed guard treats as
 * bot-reachable (`scripts/pi-bots/bridge.mjs`, `scripts/pi-bots/mcp_writer.mjs`,
 * `servers/shared/project-bot-shares.js`), so they never import the ledger module itself: the
 * ledger INSTALLS itself here when it is imported (the gateway's pre-listen converter and
 * `scripts/pi-bots/bridge.mjs` both do), exactly like `bot-def-seal.js` and `bot-schedule-seam.js`.
 *
 * THIS MODULE IMPORTS NOTHING AND HOLDS NO SECRET.
 *
 * NOTHING INSTALLED means "this process has no ledger": `botShareDecisionSealed()` answers null, so
 * a READER keeps the plain crow.db read (a bot's own MCP child — not a boundary for a process that
 * can already write the row) and a WRITER refuses with `BOT_SHARE_LEDGER_UNAVAILABLE` (granting or
 * revoking a share is an owner action, and it only ever happens host-side).
 *
 * WHERE IT IS INSTALLED every writer THROWS when the ledger cannot record it — the row is then left
 * alone too, because the ledger, not the row, is the authority. The store translates any such
 * failure into its one `ledger_unavailable` refusal.
 *
 * ONE SLOT PER PROCESS, NOT PER MODULE INSTANCE: the slot lives on `globalThis` under a registered
 * symbol, so every copy of this file in a process shares one installation.
 */

/** Thrown by the writers in a process with no ledger installed. */
export const BOT_SHARE_LEDGER_UNAVAILABLE = "BOT_SHARE_LEDGER_UNAVAILABLE";

const SLOT = Symbol.for("crow.bot-share-ledger/1");
const IMPL_KEYS = [
  "decision", "snapshot", "shareFor", "shareForPair", "holdsAny", "grant", "revoke", "revokeAllForBot",
  "revokeAllForProject",
];
const slot = globalThis[SLOT] || (globalThis[SLOT] = Object.fromEntries(IMPL_KEYS.map((k) => [k, null])));

/**
 * Install the ledger's implementation:
 *   decision(opts)                          → "rows" | "ledger" | "none"
 *   snapshot(opts)                          → { ok, doc, reason }
 *   shareFor(doc, projectId, botId, uuid)   → { level } | null
 *   shareForPair(doc, projectId, botId)      → { level, project_uuid } | null
 *   holdsAny(doc, botId)                    → boolean
 *   grant({projectId, botId, level, projectUuid}, opts) → { gen, level }   (throws on failure)
 *   revoke({projectId, botId}, opts)        → { gen, changed }
 *   revokeAllForBot(botId, opts)            → { gen, revoked }
 *   revokeAllForProject(projectId, opts)    → { gen, revoked }
 */
export function installBotShareLedger(impl = {}) {
  for (const k of IMPL_KEYS) slot[k] = typeof impl[k] === "function" ? impl[k] : null;
}

/** Forget the installed implementation (the test seam, and a gateway that could not load it). */
export function clearBotShareLedger() {
  for (const k of IMPL_KEYS) slot[k] = null;
}

/** True when this process can decide and record a bot's project shares. */
export function botShareLedgerInstalled() {
  return typeof slot.decision === "function" && typeof slot.snapshot === "function";
}

/**
 * Who decides this bot's project shares here (`"rows"` pre-era, `"ledger"` after the conversion,
 * `"none"` when nothing grants) — or `null` when this process has no ledger at all.
 */
export function botShareDecisionSealed(opts) {
  if (typeof slot.decision !== "function") return null;
  try { return slot.decision(opts); } catch { return "none"; }
}

/** The ledger as it stands: `{ ok, doc, reason }`, or null when this process has no ledger. */
export function botShareSnapshotSealed(opts) {
  if (typeof slot.snapshot !== "function") return null;
  try { return slot.snapshot(opts); } catch { return { ok: false, doc: null, reason: "unreadable" }; }
}

/** The live entry for one (project, bot) pair whose project uuid matches, or null. */
export function botShareEntrySealed(doc, projectId, botId, projectUuid) {
  if (typeof slot.shareFor !== "function") return null;
  try { return slot.shareFor(doc, projectId, botId, projectUuid); } catch { return null; }
}

/** The live entry for one (project, bot) pair, whatever uuid it was granted on, or null. */
export function botSharePairSealed(doc, projectId, botId) {
  if (typeof slot.shareForPair !== "function") return null;
  try { return slot.shareForPair(doc, projectId, botId); } catch { return null; }
}

/** Does the ledger hold any live entry for this bot? False with no ledger installed (no authority). */
export function botHoldsAnyShareSealed(doc, botId) {
  if (typeof slot.holdsAny !== "function") return false;
  try { return slot.holdsAny(doc, botId) === true; } catch { return false; }
}

function unavailable() {
  const err = new Error("Crow cannot record a project share in this process (no owner share ledger installed).");
  err.code = BOT_SHARE_LEDGER_UNAVAILABLE;
  return err;
}

/** Record one owner grant in the ledger. Throws on failure: the caller must then write no row. */
export function botShareGrantSealed(grant, opts) {
  if (typeof slot.grant !== "function") throw unavailable();
  return slot.grant(grant, opts);
}

/** Revoke one pair in the ledger (the entry becomes a tombstone). */
export function botShareRevokeSealed(pair, opts) {
  if (typeof slot.revoke !== "function") throw unavailable();
  return slot.revoke(pair, opts);
}

/**
 * Revoke every ledger entry a bot holds. A process with NO ledger has nothing to record (its caller
 * still removes the rows it can see); a process WITH one throws when the write fails, so the caller
 * changes no row either.
 */
export function botShareRevokeAllForBotSealed(botId, opts) {
  if (typeof slot.revokeAllForBot === "function") return slot.revokeAllForBot(botId, opts);
  if (botShareLedgerInstalled()) throw unavailable();
  return { gen: 0, revoked: 0 };
}

/** Revoke every ledger entry pointing at a project. Same rule as `botShareRevokeAllForBotSealed`. */
export function botShareRevokeAllForProjectSealed(projectId, opts) {
  if (typeof slot.revokeAllForProject === "function") return slot.revokeAllForProject(projectId, opts);
  if (botShareLedgerInstalled()) throw unavailable();
  return { gen: 0, revoked: 0 };
}