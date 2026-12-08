// Bot ↔ project share store (Phase 1).
//
// A share is one row in `project_bot_shares`: this instance's owner granted a bot access to a
// project at `read` or `read_write`. Rows are never deleted — a revoke sets `revoked_at` — and the
// partial unique index keeps at most one LIVE row per (project, bot), so a revoked row and a fresh
// grant coexist.
//
// Two things make a stored row weaker than it looks, and both are evaluated on EVERY call (there is
// no caching: a share's reach must follow the tables, never the moment it was granted):
//   - OUTSIDE MEMBER. While either project — the shared one or the bot's own home project — has an
//     active `project_members` row whose contact is not the local owner, the share is SUSPENDED.
//     Grant is refused then, and use is refused with reason "outside_member". The local owner is the
//     `contact_id IS NULL` row (the partial unique index `idx_project_members_local_owner`), so the
//     test is `contact_id IS NOT NULL AND revoked_at IS NULL`; live Crow-to-Crow members are contact
//     rows and count the same way.
//   - GONE. A project that is archived (`status='archived'`, the user's lifecycle state) or
//     tombstoned (`archived_at` set, which only a permanent delete writes — see
//     servers/shared/project-lifecycle.js) resolves to no access, and so does a bot whose
//     `pi_bot_defs` row is gone. The share row is left as it was, so archiving and restoring, or a
//     later re-created bot def, cannot resurrect reach it should not have.
//
// Grant and revoke are owner-only at the caller (the dashboard session check) and are written to
// BOTH projects' `project_audit_log` via appendAudit, naming the other project by id only.
//
// THE ROW IS A MIRROR, THE OWNER LEDGER IS THE AUTHORITY. The row is bot-writable (crow.db is bound
// read-write into every contained bot), so where this process has the owner share ledger
// (`servers/shared/bot-share-seam.js`, installed by the gateway and the bot host), a share exists
// only with a live ledger entry for (project, bot) whose `project_uuid` matches the project row, and
// its LEVEL comes from the ledger. A grant or revoke writes the ledger FIRST and the row second, and
// a ledger write that fails changes no row at all (fail closed, `ledger_unavailable`).
//
// A process WITHOUT the ledger (a bot's own stdio MCP child) keeps the plain row read: that is not
// a boundary for a process that can already write the row, and it can only affect its own call.
//
// See the private engineering notes for the Phase 1 share design.

import { AclError, appendAudit, assertProjectExists } from "./project-acl.js";
import { botDefVerifyInstalled, verifyBotDefSealed } from "./bot-def-seal.js";
import {
  BOT_SHARE_LEDGER_UNAVAILABLE, botHoldsAnyShareSealed, botShareDecisionSealed, botShareEntrySealed,
  botShareGrantSealed, botSharePairSealed, botShareRevokeAllForBotSealed, botShareRevokeSealed,
  botShareSnapshotSealed,
} from "./bot-share-seam.js";

export const SHARE_LEVELS = Object.freeze(["read", "read_write"]);

export class ShareError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ShareError";
    this.code = code || "bad_level";
  }
}

const auditTarget = (botId) => `bot:${botId}`;

const noAccess = () => ({ kind: "none", level: null, suspended: false, reason: null });

async function loadProjectRow(db, projectId) {
  const { rows } = await db.execute({
    sql: "SELECT id, uuid, name, status, archived_at FROM project_spaces WHERE id = ? LIMIT 1",
    args: [Number(projectId)],
  });
  return rows[0] || null;
}

// ─── the owner ledger ──────────────────────────────────────────────────────
// `null` = this process has no ledger (plain row read); otherwise the ledger's own decision for
// this instance: "rows" (pre-era), "ledger" (the ledger decides) or "none" (nothing grants).
const shareDecision = () => botShareDecisionSealed();

/** The ledger document when the ledger decides, else null. */
function ledgerDoc(decision) {
  if (decision !== "ledger") return null;
  const snap = botShareSnapshotSealed();
  return snap && snap.ok ? snap.doc : null;
}

/**
 * The filter a READER applies to a joined share row: null → the row decides (today's read), a
 * function → it says whether the row is a share, and stamps the LEDGER's level onto it.
 */
function ledgerFilter(decision, doc) {
  if (decision === null || decision === "rows") return null;
  if (decision !== "ledger" || !doc) return () => false;
  return (row) => {
    const entry = botShareEntrySealed(doc, row.project_id, row.bot_id, row.project_uuid);
    if (!entry) return false;
    row.level = entry.level;
    return true;
  };
}

/** A refused owner write: the ledger is the only thing that can grant or record, and it is not answering. */
export function shareLedgerUnavailable() {
  return new ShareError(
    "Crow couldn't save this sharing change because its sharing records can't be read right now. Try again, or check the gateway log.",
    "ledger_unavailable",
  );
}

/**
 * Record an owner GRANT in the ledger, translating "no ledger in this process" into the store's
 * `ledger_unavailable`. Any other failure (locked, corrupt, unreadable) propagates as it is: the
 * caller then writes no row, so a share is never granted without its record.
 */
function writeLedger(fn) {
  try {
    return fn();
  } catch (err) {
    if (err && err.code === BOT_SHARE_LEDGER_UNAVAILABLE) throw shareLedgerUnavailable();
    throw err;
  }
}

/**
 * Record a REVOKE in the ledger, and stop when it cannot be recorded: since the ledger is the
 * authority, a revoke that is not in it did not happen, so the caller must then leave the row as it
 * is (the owner retries once the ledger answers). Every ledger failure — unsafe, corrupt, missing
 * after the conversion, locked — is the store's one `ledger_unavailable` refusal.
 */
function writeLedgerRevoke(fn) {
  try {
    fn();
    return null;
  } catch {
    return shareLedgerUnavailable();
  }
}

/**
 * After a revoke the ledger could not record: when the ledger still READS (a held lock, a secrets
 * dir that cannot take the temp file), the row is revoked anyway, because readers need the row AND
 * the entry, so reach ends now; the live entry then shows as `ledger-only` until the owner retries.
 * An unreadable ledger already grants nothing, so its rows are left as they are.
 */
function ledgerStillReads() {
  const snap = botShareSnapshotSealed();
  return Boolean(snap && snap.ok);
}

/**
 * The bot's row through the store's VERIFIED read, for a caller that has no key of its own: the
 * seam's synchronous verify (the same era decision the bridge's spawn gate makes) runs on a row read
 * here, and an unverified row is "no bot" — a definition changed outside Crow decides nothing about
 * a share (round C, item E4). Null when the row is missing or does not verify.
 *
 * Exported for `project-share-scope.js`, whose default (uninjected) read uses it too: the two files
 * must answer the same way. Only a process WITH the store installed reaches it (`botDefVerifyInstalled`).
 */
export async function verifiedBotRowOrNull(db, botId) {
  if (botId == null || botId === "") return null;
  let rows;
  try {
    ({ rows } = await db.execute({ sql: "SELECT * FROM pi_bot_defs WHERE bot_id = ? LIMIT 1", args: [String(botId)] }));
  } catch {
    return null;
  }
  const row = rows?.[0] || null;
  if (!row) return null;
  return verifyBotDefSealed(row).ok ? row : null;
}

/**
 * The bot's row, verified.
 *
 * An INJECTED `botRow` is the caller's own verified read and is used as it is. With no injection the
 * read follows the process (round C, item E4): a GATEWAY-side caller (the store is installed, so the
 * seam has a verifier) DEFAULT-VERIFIES and an unverified row reads as no bot at all; a bot's own MCP
 * child (no store, no key) keeps the plain read, which can only affect that bot's own call.
 */
async function loadBotRow(db, botId, botRow) {
  if (botRow !== undefined) return (typeof botRow === "function" ? await botRow() : botRow) || null;
  if (botDefVerifyInstalled()) return verifiedBotRowOrNull(db, botId);
  const { rows } = await db.execute({
    sql: "SELECT bot_id, display_name, project_id, definition FROM pi_bot_defs WHERE bot_id = ? LIMIT 1",
    args: [String(botId)],
  });
  return rows[0] || null;
}

/** The bot's home project id, or null when the def names none. */
function homeOf(bot) {
  return bot && bot.project_id != null ? Number(bot.project_id) : null;
}

/** A project that can be shared into: exists and is neither archived nor tombstoned. */
function assertLiveProject(project) {
  if (!project || project.archived_at || String(project.status) === "archived") {
    throw new ShareError(`Project #${project && project.id} is not available`, "project_not_found");
  }
}

/**
 * Active `project_members` rows whose contact is not the local owner: the "outside member" the
 * Phase 1 rule watches on both sides of a share.
 */
export async function outsideMembers(db, projectId) {
  const { rows } = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM project_members
           WHERE project_id = ? AND contact_id IS NOT NULL AND revoked_at IS NULL`,
    args: [Number(projectId)],
  });
  return { count: Number(rows[0] && rows[0].n) || 0 };
}

/** Audits a share event to the shared project's log and to the bot's home project's log. */
async function auditBoth(db, { action, project, home, botId, payload }) {
  await appendAudit(db, {
    project_id: Number(project.id), actor_type: "local", action, target: auditTarget(botId), payload,
  });
  if (home == null || Number(home.id) === Number(project.id) || home.archived_at) return;
  await appendAudit(db, {
    project_id: Number(home.id), actor_type: "local", action, target: auditTarget(botId),
    payload: { ...payload, project_id: Number(project.id) },
  });
}

/**
 * Whether the bot can invoke a peer's tools at all: this instance's `remote_invocation` flag is on
 * AND the bot selects at least one remote capability. A live share blocks that proxy, so the caller
 * uses this to warn that the warning toggle is about to be inert for this bot.
 *
 * Both halves are resolved LAZILY, here and nowhere else: the settings registry and the pi-bots
 * remote-block helper are dashboard/bridge code, and a server that only imports this store (to
 * resolve a bot's access) must not pull them in.
 */
async function remoteInvocationOn(db, bot) {
  let mods;
  try {
    mods = await Promise.all([
      import("../gateway/dashboard/settings/registry.js"),
      import("../../scripts/pi-bots/remote-blocks.mjs"),
    ]);
  } catch {
    // A helper that cannot be loaded only means the warning is unavailable: report it off rather
    // than fail a grant that has nothing to do with remote invocation.
    return false;
  }
  const { readSetting } = mods[0];
  const { parseRemoteInvocationFlag, remoteServersForBot } = mods[1];
  let raw = null;
  try { raw = await readSetting(db, "feature_flags"); } catch { return false; }
  if (!parseRemoteInvocationFlag(raw)) return false;
  let def = {};
  try { def = bot.definition ? JSON.parse(bot.definition) : {}; } catch { return false; }
  return remoteServersForBot(def).length > 0;
}

/**
 * Grant (or re-grant) the bot access to a project. Upserts the single live row, reporting whether
 * it was created, its level changed, or nothing was touched; a fresh grant or a level change is
 * audited to both projects.
 *
 * @param {object} db
 * @param {{ projectId: number|string, botId: string, level: string }} opts
 * @returns {Promise<{ id: number, changed: "created"|"level_changed"|"unchanged", remoteInvocationOn: boolean }>}
 * @throws {ShareError} bad_level | bot_not_found | project_not_found | same_project | outside_members
 *   | ledger_unavailable (no owner share ledger here, or it cannot be read: nothing is granted)
 */
export async function grantShare(db, { projectId, botId, level, botRow } = {}) {
  if (!SHARE_LEVELS.includes(level)) {
    throw new ShareError(`Share level must be one of ${SHARE_LEVELS.join(", ")}`, "bad_level");
  }
  const bot = await loadBotRow(db, botId, botRow);
  if (!bot) throw new ShareError(`Bot ${botId} not found`, "bot_not_found");

  const project = await loadProjectRow(db, projectId);
  if (!project) throw new ShareError(`Project #${projectId} not found`, "project_not_found");
  try {
    await assertProjectExists(db, Number(project.id));
  } catch (err) {
    // assertProjectExists refuses the tombstone (archived_at); map it to this store's vocabulary.
    if (err instanceof AclError) throw new ShareError(`Project #${projectId} is not available`, "project_not_found");
    throw err;
  }
  assertLiveProject(project);

  const id = Number(project.id);
  const homeId = homeOf(bot);
  if (homeId === id) {
    throw new ShareError(`Project #${id} is the bot's own project`, "same_project");
  }
  const home = homeId == null ? null : await loadProjectRow(db, homeId);
  if ((await outsideMembers(db, id)).count > 0) {
    throw new ShareError(`Project #${id} has an outside member`, "outside_members");
  }
  if (home && (await outsideMembers(db, home.id)).count > 0) {
    throw new ShareError(`The bot's own project #${home.id} has an outside member`, "outside_members");
  }

  // LEDGER FIRST, then the row: a grant that cannot be recorded grants nothing, and the project uuid
  // read here binds the entry to THIS project row (a reused id inherits nothing).
  const decision = shareDecision();
  if (decision === "ledger") {
    const projectUuid = project.uuid == null ? "" : String(project.uuid);
    if (!projectUuid) throw shareLedgerUnavailable();
    writeLedger(() => botShareGrantSealed({ projectId: id, botId: String(botId), level, projectUuid }));
  } else if (decision !== "rows") {
    throw shareLedgerUnavailable();
  }

  const { rows } = await db.execute({
    sql: `SELECT id, level FROM project_bot_shares
           WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL LIMIT 1`,
    args: [id, String(botId)],
  });
  const live = rows[0] || null;
  let shareId;
  let changed;
  if (!live) {
    const r = await db.execute({
      sql: "INSERT INTO project_bot_shares (project_id, bot_id, level, granted_by) VALUES (?, ?, ?, 'owner')",
      args: [id, String(botId), level],
    });
    shareId = Number(r.lastInsertRowid);
    changed = "created";
  } else if (String(live.level) !== level) {
    await db.execute({ sql: "UPDATE project_bot_shares SET level = ? WHERE id = ?", args: [level, Number(live.id)] });
    shareId = Number(live.id);
    changed = "level_changed";
  } else {
    shareId = Number(live.id);
    changed = "unchanged";
  }

  if (changed !== "unchanged") {
    await auditBoth(db, {
      action: changed === "created" ? "share.grant" : "share.level_changed",
      project, home, botId, payload: { level },
    });
  }
  return { id: shareId, changed, remoteInvocationOn: await remoteInvocationOn(db, bot) };
}

/**
 * Revoke the bot's share of a project: `revoked_at`, never a delete. Audited to both logs.
 *
 * The LEDGER goes FIRST. A revoke it cannot record refuses (`ledger_unavailable`); the row is still
 * revoked when the ledger reads (so reach ends now and the entry lists as `ledger-only`), and left
 * live when it does not (an unreadable ledger grants nothing). A pair whose row is already gone (a bot can revoke or delete its
 * own row) is still revoked when the ledger holds a live entry for it, so a share can never be
 * hidden from the owner by editing the bot-writable table.
 * @throws {ShareError} no_such_share (neither a live row nor a live ledger entry)
 *   | ledger_unavailable (no owner share ledger here, or it cannot record the revoke)
 */
export async function revokeShare(db, { projectId, botId, botRow } = {}) {
  const id = Number(projectId);
  const key = String(botId);
  const decision = shareDecision();
  // No ledger in this process at all (a bot's own MCP child): an owner action is never taken here.
  if (decision === null) throw shareLedgerUnavailable();

  const { rows } = await db.execute({
    sql: `SELECT id, level FROM project_bot_shares
           WHERE project_id = ? AND bot_id = ? AND revoked_at IS NULL LIMIT 1`,
    args: [id, key],
  });
  const live = rows[0];
  const doc = ledgerDoc(decision);
  const entry = doc ? botSharePairSealed(doc, id, key) : null;
  if (!live && !entry) throw new ShareError(`No live share of project #${id} with bot ${botId}`, "no_such_share");

  // LEDGER FIRST, whatever the decision is (a revoke can only remove reach). A ledger that cannot
  // record it stops the call: before the row when it cannot be read, after the row when it can.
  const ledgerFailed = writeLedgerRevoke(() => botShareRevokeSealed({ projectId: id, botId: key }));
  if (ledgerFailed && !ledgerStillReads()) throw ledgerFailed;

  const revokeRow = live
    ? await db.execute({
      sql: "UPDATE project_bot_shares SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL",
      args: [Number(live.id)],
    })
    : null;

  const bot = await loadBotRow(db, botId, botRow);
  const homeId = homeOf(bot);
  const project = await loadProjectRow(db, id);
  const home = homeId == null || homeId === id ? null : await loadProjectRow(db, homeId);
  const level = live ? String(live.level) : (entry && entry.level ? String(entry.level) : null);
  await auditBoth(db, {
    action: "share.revoke",
    project: project || { id },
    home,
    botId,
    payload: level ? { level } : {},
  });
  // A revoked row is audited FIRST, then the call refuses (the same order as revokeAllSharesForBot):
  // the owner's retry finishes the entry that is still `ledger-only`.
  if (ledgerFailed) throw ledgerFailed;
  return { ledgerOnly: !live, rowRevoked: Boolean(revokeRow) };
}

/**
 * What the bot may do with `projectId` right now.
 *   - `home`: the project is the bot's own (`pi_bot_defs.project_id`), so no share is involved;
 *   - `share`: a live share grants `level`, `suspended` while either side has an outside member;
 *   - `none`: no live share, or the project is archived/tombstoned, or the bot def is gone.
 * @returns {Promise<{ kind: "home"|"share"|"none", level: null|"read"|"read_write",
 *   suspended: boolean, reason: null|"outside_member" }>}
 */
export async function resolveBotAccess(db, botId, projectId, { botRow } = {}) {
  if (botId == null || projectId == null) return noAccess();
  // THE DEFAULT READ VERIFIES WHERE THE STORE IS INSTALLED (round C, item E4): a gateway-side caller
  // (every share decision on this instance's own MCP mounts) never takes a home project from a row
  // nothing can vouch for. A bot's own child process has no store installed and keeps the plain
  // read, which can only affect the caller's own call.
  let injected = botRow;
  if (injected === undefined && botDefVerifyInstalled()) {
    injected = await verifiedBotRowOrNull(db, botId);
    if (!injected) return noAccess();
  }
  const { rows } = await db.execute({
    sql: `SELECT p.status, p.archived_at, p.uuid AS project_uuid, d.bot_id, d.project_id AS home_project_id,
                 s.id AS share_id, s.level AS share_level,
                 (SELECT COUNT(*) FROM project_members m
                   WHERE m.project_id = p.id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS project_outside,
                 (SELECT COUNT(*) FROM project_members m
                   WHERE m.project_id = d.project_id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS home_outside
            FROM project_spaces p
            LEFT JOIN pi_bot_defs d ON d.bot_id = ?
            LEFT JOIN project_bot_shares s ON s.bot_id = d.bot_id AND s.project_id = p.id AND s.revoked_at IS NULL
           WHERE p.id = ?
           LIMIT 1`,
    args: [String(botId), Number(projectId)],
  });
  const row = rows[0];
  if (!row || !row.bot_id) return noAccess();
  if (injected !== undefined) {
    // A VERIFIED row decides the home side (the caller's read); the share side is this table's.
    const verified = typeof injected === "function" ? await injected() : injected;
    if (!verified) return noAccess();
    row.home_project_id = verified.project_id ?? null;
    row.home_outside = 0;
    if (row.home_project_id != null) {
      const r2 = await db.execute({
        sql: `SELECT COUNT(*) AS n FROM project_members
               WHERE project_id = ? AND contact_id IS NOT NULL AND revoked_at IS NULL`,
        args: [Number(row.home_project_id)],
      });
      row.home_outside = Number(r2.rows[0] && r2.rows[0].n) || 0;
    }
  }
  if (row.archived_at || String(row.status) === "archived") return noAccess();
  if (row.home_project_id != null && Number(row.home_project_id) === Number(projectId)) {
    return { kind: "home", level: null, suspended: false, reason: null };
  }
  if (row.share_id == null) return noAccess();
  // The share side follows the owner ledger where this process has one, and the LEVEL is the
  // ledger's: a row edited to `read_write` grants nothing more than the owner granted.
  const decision = shareDecision();
  if (decision !== null && decision !== "rows") {
    if (decision !== "ledger") return noAccess();
    const doc = ledgerDoc(decision);
    const entry = doc ? botShareEntrySealed(doc, projectId, row.bot_id, row.project_uuid) : null;
    if (!entry) return noAccess();
    row.share_level = entry.level;
  }
  const suspended = Number(row.project_outside) > 0 || Number(row.home_outside) > 0;
  return {
    kind: "share", level: String(row.share_level), suspended,
    reason: suspended ? "outside_member" : null,
  };
}

/**
 * Revoke every live share the bot holds, auditing `share.revoke` (payload `{ reason }`) to each
 * shared project's log. A no-op when it holds none. Used when the bot itself is deleted, so a bot
 * later created with the same id inherits nothing.
 *
 * The ledger goes first (a bot re-created with this id inherits nothing). This path only ever
 * REMOVES authority, so wherever this process has the ledger it is ATTEMPTED whatever the era says
 * (a held era with a readable file still gets its tombstones). A ledger that cannot record it
 * REFUSES — the caller (the bot delete) then stops before the definition row goes — after revoking
 * the rows when the ledger still reads (reach ends; the entries list as `ledger-only`), before
 * touching them when it does not. A process with no ledger at
 * all (a bot's own MCP child) has nothing to record and revokes the rows it can see.
 * @throws {ShareError} ledger_unavailable (this process has a ledger that cannot record the revoke)
 */
export async function revokeAllSharesForBot(db, botId, { reason = "bot_deleted" } = {}) {
  const decision = shareDecision();
  const ledgerFailed = decision !== null
    ? writeLedgerRevoke(() => botShareRevokeAllForBotSealed(String(botId)))
    : null;
  if (ledgerFailed && !ledgerStillReads()) throw ledgerFailed;
  const { rows } = await db.execute({
    sql: "SELECT DISTINCT project_id FROM project_bot_shares WHERE bot_id = ? AND revoked_at IS NULL ORDER BY project_id",
    args: [String(botId)],
  });
  if (rows.length) {
    await db.execute({
      sql: "UPDATE project_bot_shares SET revoked_at = datetime('now') WHERE bot_id = ? AND revoked_at IS NULL",
      args: [String(botId)],
    });
    for (const row of rows) {
      await appendAudit(db, {
        project_id: Number(row.project_id), actor_type: "local", action: "share.revoke",
        target: auditTarget(botId), payload: { reason },
      });
    }
  }
  // The bot delete still stops here: the definition row stays until the ledger records the revoke.
  if (ledgerFailed) throw ledgerFailed;
}

/**
 * Does the bot hold any live share, suspended ones included? A suspended share does not grant
 * access, but it still blocks the bot's remote-proxy blocks, so a suspension must not be usable to
 * regain them.
 */
export async function botHoldsLiveShare(db, botId) {
  // A suspended share does not grant access but still blocks the remote proxy, so this asks the
  // ledger for "any live entry", never the joined, lifecycle-filtered list.
  const decision = shareDecision();
  if (decision !== null && decision !== "rows") {
    if (decision !== "ledger") return false; // held: no share applies
    const doc = ledgerDoc(decision);
    // The ledger went unreadable between the two reads: report a share, so the blocks stay off.
    return doc ? botHoldsAnyShareSealed(doc, String(botId)) : true;
  }
  const { rows } = await db.execute({
    sql: "SELECT 1 AS x FROM project_bot_shares WHERE bot_id = ? AND revoked_at IS NULL LIMIT 1",
    args: [String(botId)],
  });
  return rows.length > 0;
}

// Live rows joined to their project and bot, with the outside-member counts of both sides, so one
// query answers "what is shared, and is it currently suspended".
const LIST_SQL = `
  SELECT s.id, s.project_id, p.uuid AS project_uuid, p.name AS project_name, s.bot_id,
         COALESCE(d.display_name, s.bot_id) AS bot_name, s.level, s.granted_at,
         (SELECT COUNT(*) FROM project_members m
           WHERE m.project_id = s.project_id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS project_outside,
         (SELECT COUNT(*) FROM project_members m
           WHERE m.project_id = d.project_id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS home_outside
    FROM project_bot_shares s
    JOIN project_spaces p ON p.id = s.project_id
    LEFT JOIN pi_bot_defs d ON d.bot_id = s.bot_id
   WHERE s.revoked_at IS NULL AND `;

function listRow(row) {
  const suspended = Number(row.project_outside) > 0 || Number(row.home_outside) > 0;
  return {
    id: Number(row.id),
    project_id: Number(row.project_id),
    project_name: row.project_name == null ? null : String(row.project_name),
    bot_id: String(row.bot_id),
    bot_name: row.bot_name == null ? null : String(row.bot_name),
    level: String(row.level),
    granted_at: row.granted_at == null ? null : String(row.granted_at),
    suspended,
    reason: suspended ? "outside_member" : null,
  };
}

// The names a ledger-only share is listed with: the project row's name and the bot's display name,
// the same joins LIST_SQL makes, plus the outside-member counts of both sides.
const LEDGER_ONLY_SQL = `
  SELECT p.name AS project_name, COALESCE(d.display_name, ?) AS bot_name,
         (SELECT COUNT(*) FROM project_members m
           WHERE m.project_id = p.id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS project_outside,
         (SELECT COUNT(*) FROM project_members m
           WHERE m.project_id = d.project_id AND m.contact_id IS NOT NULL AND m.revoked_at IS NULL) AS home_outside
    FROM project_spaces p
    LEFT JOIN pi_bot_defs d ON d.bot_id = ?
   WHERE p.id = ?
   LIMIT 1`;

/**
 * Live LEDGER entries whose crow.db row is revoked or gone: a share a bot hid by editing the one
 * table it can write. Listed in the ROW SHAPE with the ledger's level (`id: null`, `ledger_only:
 * true`), so every existing listing shows it as a share. Only the ledger's own decision can see
 * one, and it grants nothing on its own: the readers still require a live row.
 *
 * @param {{projectId?: number, botId?: string, have: Set<string>}} where `have` is the pairs the
 *   live rows already listed (never listed twice).
 */
async function ledgerOnlyShares(db, doc, { projectId = null, botId = null, have = new Set() } = {}) {
  const out = [];
  for (const [key, entry] of Object.entries(doc && doc.live ? doc.live : {})) {
    if (have.has(key)) continue;
    const at = key.indexOf(":");
    const pid = Number(key.slice(0, at));
    const bid = key.slice(at + 1);
    if (!Number.isSafeInteger(pid) || pid < 1 || bid === "") continue;
    if (projectId != null && pid !== Number(projectId)) continue;
    if (botId != null && bid !== String(botId)) continue;
    const { rows } = await db.execute({ sql: LEDGER_ONLY_SQL, args: [bid, bid, pid] });
    const joined = rows[0] || null;
    const suspended = Number(joined && joined.project_outside) > 0 || Number(joined && joined.home_outside) > 0;
    out.push({
      id: null,
      project_id: pid,
      project_name: joined && joined.project_name != null ? String(joined.project_name) : null,
      bot_id: bid,
      bot_name: joined && joined.bot_name != null ? String(joined.bot_name) : bid,
      level: String(entry.level),
      granted_at: entry.granted_at == null ? null : String(entry.granted_at),
      suspended,
      reason: suspended ? "outside_member" : null,
      ledger_only: true,
    });
  }
  return out;
}

/** The pairs a set of live rows names (the dedupe key of a listing). */
const pairsOf = (rows) => new Set(rows.map((r) => `${Number(r.project_id)}:${String(r.bot_id)}`));

/** Live shares of one project, oldest grant first. */
export async function listSharesForProject(db, projectId) {
  const { rows } = await db.execute({
    sql: LIST_SQL + "s.project_id = ? ORDER BY s.granted_at, s.id",
    args: [Number(projectId)],
  });
  const decision = shareDecision();
  const doc = ledgerDoc(decision);
  const keep = ledgerFilter(decision, doc);
  const listed = (keep ? rows.filter(keep) : rows).map(listRow);
  if (!doc) return listed;
  return listed.concat(await ledgerOnlyShares(db, doc, { projectId, have: pairsOf(rows) }));
}

/** Live shares held by one bot, oldest grant first. */
export async function listSharesForBot(db, botId) {
  const { rows } = await db.execute({
    sql: LIST_SQL + "s.bot_id = ? ORDER BY s.granted_at, s.id",
    args: [String(botId)],
  });
  const decision = shareDecision();
  const doc = ledgerDoc(decision);
  const keep = ledgerFilter(decision, doc);
  const listed = (keep ? rows.filter(keep) : rows).map(listRow);
  if (!doc) return listed;
  return listed.concat(await ledgerOnlyShares(db, doc, { botId, have: pairsOf(rows) }));
}