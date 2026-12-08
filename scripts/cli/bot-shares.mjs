#!/usr/bin/env node
/**
 * `bot-shares` — the owner's way to approve, inspect and revoke a bot's project share.
 *
 * A share decides file roots at spawn, which MCP mounts a bot may call and the remote-proxy blocks,
 * so its AUTHORITY is the owner's ledger (`<CROW_HOME>/secrets/bot-shares.json`,
 * `servers/shared/bot-share-ledger.js`), never the bot-writable `project_bot_shares` row in crow.db.
 * The pre-listen converter judges every row that existed before the ledger as HELD (a contained bot
 * can write the table, so nothing about a row says who wrote it), and a held row grants nothing until
 * the owner approves it here.
 *
 *   node scripts/cli/bot-shares.mjs --list
 *       Every LIVE `project_bot_shares` row (revoked_at IS NULL) with its project (id, uuid, name),
 *       its bot, its row level and its state, plus every LIVE LEDGER entry that has no live row —
 *       a share a bot hid by deleting or revoking its own row:
 *         granted          the ledger holds a live entry for this pair and this project uuid; the
 *                          entry's LEVEL is what the bot gets and what is printed
 *         held             no ledger entry (a row nothing approved)
 *         tombstoned       the pair was revoked; a row written later grants nothing
 *         uuid-mismatch    an entry exists, but it was granted on another project row's uuid
 *         project-missing  the row's project is not in this instance's project list
 *         ledger-only      the ledger holds a live entry and the table has no live row (listed
 *                          with the project id, the bot id and the ledger's level; the project's
 *                          name too when its row still exists)
 *
 *   node scripts/cli/bot-shares.mjs --show <project_id> <bot_id>
 *       The row's project id, uuid and name, the bot id, the ROW level, the state above and whether
 *       the bot's definition verifies, then the 32-hex approval digest: the first 32 hex of
 *       sha256 over `{v:1, projectId, projectUuid, botId, level}` (one fixed key order, so the same
 *       row always prints the same digest).
 *
 *   node scripts/cli/bot-shares.mjs --approve <project_id> <bot_id> <digest>
 *       Re-reads the row and recomputes the digest; refuses (exit 1, nothing written) when the
 *       digest differs, when there is no live row, when the project is archived or tombstoned, when
 *       the bot's definition does not verify, or for the two rules `grantShare` itself applies: the
 *       project is the bot's own home project, or either the shared project or that home project
 *       has an outside member. Otherwise it records the grant in the ledger with the ROW's level,
 *       bound to the project row's uuid, and prints one line saying so.
 *
 *   node scripts/cli/bot-shares.mjs --revoke <project_id> <bot_id>
 *       Tombstones the pair in the ledger (kept, never reused), whether or not a row exists.
 *
 * Run it on the Crow host as the user the gateway runs as, with that instance's CROW_HOME (and
 * CROW_DB_PATH / CROW_DATA_DIR when they are set for it). crow.db is opened READ-ONLY and this
 * command never writes it: the only file it writes is the owner ledger (0600, under the secrets
 * dir). A crow.db that does not belong to this CROW_HOME is refused, so an approval can never
 * land in another instance's ledger. Every value read from the database is printed through
 * `safeText` (a contained bot can write these tables).
 *
 * Exit codes: 0 done, 1 refused (nothing written), 2 bad arguments or the wrong instance.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import {
  BOT_SHARE_LEVELS, botShareLedgerPath, readBotShareEraState, readBotShareLedger,
  shareLedgerKey, writeLedgerGrant, writeLedgerRevoke,
} from "../../servers/shared/bot-share-ledger.js";
import { verifiedBotRowOrNull, outsideMembers } from "../../servers/shared/project-bot-shares.js";
// Installs the synchronous bot-definition verifier that `verifiedBotRowOrNull` calls.
import "../../servers/shared/bot-def-store.js";
import { safeText } from "./bot-def-reapprove.mjs";
import { dbBelongsToHome } from "./bot-schedules.mjs";

const USAGE = `usage:
  node scripts/cli/bot-shares.mjs --list
  node scripts/cli/bot-shares.mjs --show <project_id> <bot_id>
  node scripts/cli/bot-shares.mjs --approve <project_id> <bot_id> <digest>
  node scripts/cli/bot-shares.mjs --revoke <project_id> <bot_id>`;

const DIGEST_RE = /^[0-9a-f]{32}$/;

/** A bot id, bracketed, with whitespace escaped too, so " hank" never reads as "hank". */
function shownBotId(v) {
  return `[${safeText(v).replace(/ /g, "\\u0020")}]`;
}

/** A refused value that is really a bad ARGUMENT (exit 2) rather than a refusal (exit 1). */
const usageError = (message) => ({ ok: false, usage: true, message });

function projectIdOf(raw) {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 && String(raw).trim() !== "" ? id : null;
}

function botIdOf(raw) {
  const id = String(raw ?? "").trim();
  return id === "" ? null : id;
}

/**
 * The approval digest of one share row: the first 32 hex of sha256 over the canonical JSON
 * `{v:1, projectId, projectUuid, botId, level}`. One fixed key order and coerced value types, so
 * the digest names exactly the row the operator read (a changed level, uuid or project is a
 * different digest).
 */
export function shareDigest({ projectId, projectUuid, botId, level }) {
  const body = JSON.stringify({
    v: 1,
    projectId: Number(projectId),
    projectUuid: String(projectUuid),
    botId: String(botId),
    level: String(level),
  });
  return createHash("sha256").update(body).digest("hex").slice(0, 32);
}

const readOnly = (dbFile) => new Database(dbFile, { readonly: true, fileMustExist: true });

/** The shape `verifiedBotRowOrNull` expects, over a READ-ONLY handle (SELECTs only). */
const readOnlyClient = (sqlite) => ({
  async execute({ sql, args = [] }) {
    return { rows: sqlite.prepare(sql).all(...args) };
  },
});

const DDL = {
  share: `SELECT s.id, s.project_id, s.bot_id, s.level, s.granted_at,
                 p.id AS project_id_row, p.uuid AS project_uuid, p.name AS project_name,
                 p.status AS project_status, p.archived_at AS project_archived_at
            FROM project_bot_shares s
            LEFT JOIN project_spaces p ON p.id = s.project_id
           WHERE s.revoked_at IS NULL`,
};

/** One live share row (with its project, when the project row is still there), or null. */
function readShareRow(sqlite, projectId, botId) {
  return sqlite.prepare(`${DDL.share} AND s.project_id = ? AND s.bot_id = ? ORDER BY s.id LIMIT 1`)
    .get(Number(projectId), String(botId)) || null;
}

const allLiveShares = (sqlite) => sqlite.prepare(`${DDL.share} ORDER BY s.project_id, s.bot_id`).all();

/** A project that can be shared into: its row exists and it is neither archived nor tombstoned. */
const projectUsable = (row) => Boolean(row)
  && row.project_id_row != null
  && !row.project_archived_at
  && String(row.project_status) !== "archived";

/** The project row's uuid, or null when it has none (a grant is always bound to a uuid). */
const uuidOf = (row) => (row && row.project_uuid != null && String(row.project_uuid) !== "" ? String(row.project_uuid) : null);

/** The ledger key of a row's pair, or null when the pair cannot be keyed (a bot-written bot id). */
function shareKeyOf(row) {
  try { return shareLedgerKey(row.project_id, row.bot_id); } catch { return null; }
}

/**
 * The state of one live row against the ledger (`doc` may be null when the ledger is unreadable).
 * @returns {{state: "granted"|"held"|"tombstoned"|"uuid-mismatch"|"project-missing", level: string|null}}
 *   `level` is the LEDGER's level for a granted share and the ROW's level otherwise.
 */
export function shareState(doc, row) {
  const rowLevel = row.level == null ? null : String(row.level);
  const uuid = uuidOf(row);
  if (!uuid) return { state: "project-missing", level: rowLevel };
  const key = shareKeyOf(row);
  if (key === null) return { state: "held", level: rowLevel };
  const live = doc && doc.live ? doc.live[key] : undefined;
  if (live && live.project_uuid === uuid) return { state: "granted", level: String(live.level) };
  if (live) return { state: "uuid-mismatch", level: rowLevel };
  if (doc && doc.tomb && doc.tomb[key] !== undefined) return { state: "tombstoned", level: rowLevel };
  return { state: "held", level: rowLevel };
}

function dbPath() {
  if (process.env.CROW_DB_PATH) return process.env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(process.env), "crow.db");
}

/**
 * Every live share row with its state, plus every LIVE LEDGER entry that has no live row (state
 * `ledger-only`), so a share a bot hid by deleting or revoking its own row is still listed.
 * Exported so a test can pin it without a terminal.
 * @returns {Array<{project_id, project_uuid, project_name, bot_id, row_level, level, state}>}
 */
export function listShareStates({ dbFile }) {
  const sqlite = readOnly(dbFile);
  try {
    const ledger = readBotShareLedger();
    const doc = ledger.ok ? ledger.doc : null;
    const rows = allLiveShares(sqlite).map((row) => {
      const st = shareState(doc, row);
      return {
        project_id: Number(row.project_id),
        project_uuid: uuidOf(row),
        project_name: row.project_name == null ? null : String(row.project_name),
        bot_id: String(row.bot_id),
        row_level: row.level == null ? null : String(row.level),
        level: st.level,
        state: st.state,
      };
    });
    if (!doc) return rows;
    const have = new Set(rows.map((r) => `${r.project_id}:${r.bot_id}`));
    for (const [key, entry] of Object.entries(doc.live || {})) {
      if (have.has(key)) continue;
      const at = key.indexOf(":");
      const pid = Number(key.slice(0, at));
      const bid = key.slice(at + 1);
      if (!Number.isSafeInteger(pid) || pid < 1 || bid === "") continue;
      const project = sqlite.prepare("SELECT name, uuid AS project_uuid FROM project_spaces WHERE id = ?").get(pid) || null;
      rows.push({
        project_id: pid,
        project_uuid: project ? uuidOf(project) : null,
        project_name: project && project.name != null ? String(project.name) : null,
        bot_id: bid,
        row_level: null,
        level: String(entry.level),
        state: "ledger-only",
      });
    }
    return rows;
  } finally { sqlite.close(); }
}

/**
 * The detail view of one live share row (`--show`): every value the approval digest covers, plus
 * the state and whether the bot's definition verifies, and the digest.
 * @returns {{ok: true, lines: string[], digest: string, state: string, verified: boolean}
 *   | {ok: false, usage?: boolean, message: string}}
 */
export async function showShare({ dbFile, projectId, botId } = {}) {
  const pid = projectIdOf(projectId);
  if (pid === null) return usageError("give a project id (see --list)");
  const id = botIdOf(botId);
  if (id === null) return usageError("give a bot id (see --list)");
  const sqlite = readOnly(dbFile);
  let row;
  let verified = false;
  try {
    row = readShareRow(sqlite, pid, id);
    if (!row) return { ok: false, message: `no live share of project #${pid} with bot ${shownBotId(id)} (see --list)` };
    verified = Boolean(await verifiedBotRowOrNull(readOnlyClient(sqlite), id));
  } finally { sqlite.close(); }
  const ledger = readBotShareLedger();
  const st = shareState(ledger.ok ? ledger.doc : null, row);
  const uuid = uuidOf(row);
  const digest = uuid === null ? null : shareDigest({ projectId: pid, projectUuid: uuid, botId: id, level: row.level });
  const lines = [
    `| project:  #${pid}  ${safeText(row.project_name ?? "(no project row)")}`,
    `| uuid:     ${uuid === null ? "(none)" : safeText(uuid)}`,
    `| bot:      ${shownBotId(id)}`,
    `| level:    ${safeText(row.level == null ? "(none)" : String(row.level))} (the row; an approved share uses the ledger's level)`,
    `| state:    ${st.state}${st.state === "granted" ? ` (ledger ${safeText(st.level ?? "")})` : ""}`,
    `| bot def:  ${verified ? "verified" : "NOT verified"}`,
  ];
  if (!ledger.ok) lines.push(`| ledger:   unreadable (${safeText(ledger.reason || "unknown")})`);
  // No project row means no uuid to bind a grant to, so there is nothing to approve.
  lines.push(digest === null ? "no digest: the project row is missing, so this row cannot be approved" : `digest ${digest}`);
  if (!verified) {
    lines.push(`To verify the bot first: node scripts/cli/bot-def-reapprove.mjs ${shownBotId(id)} --show`);
  }
  return { ok: true, lines, digest, state: st.state, verified };
}

const codeOf = (err) => String((err && (err.code || err.message)) || err || "error").slice(0, 80);

/**
 * Approve one held share: re-read the row, check the digest, then record the ledger grant.
 * Nothing is written on any refusal.
 * @returns {{ok: true, message: string} | {ok: false, usage?: boolean, message: string}}
 */
export async function approveShare({ dbFile, projectId, botId, digest } = {}) {
  const pid = projectIdOf(projectId);
  if (pid === null) return usageError("give a project id (see --list)");
  const id = botIdOf(botId);
  if (id === null) return usageError("give a bot id (see --list)");
  const wanted = String(digest ?? "").trim().toLowerCase();
  if (!DIGEST_RE.test(wanted)) return usageError("give the 32-hex digest that --show printed");

  const sqlite = readOnly(dbFile);
  let row;
  let bot;
  let outside = 0;
  let homeOutside = 0;
  let homeId = null;
  try {
    row = readShareRow(sqlite, pid, id);
    if (!row) return { ok: false, message: `not approved: no live share of project #${pid} with bot ${shownBotId(id)} (see --list)` };
    if (!projectUsable(row)) return { ok: false, message: `not approved: project #${pid} is archived or deleted` };
    const uuid = uuidOf(row);
    if (uuid === null) return { ok: false, message: `not approved: project #${pid} has no uuid to bind the grant to` };
    if (!BOT_SHARE_LEVELS.includes(String(row.level))) {
      return { ok: false, message: `not approved: the row's level (${safeText(row.level)}) is not a share level` };
    }
    if (shareDigest({ projectId: pid, projectUuid: uuid, botId: id, level: row.level }) !== wanted) {
      return { ok: false, message: "not approved: the digest does not match the share as it stands now (run --show again)" };
    }
    const client = readOnlyClient(sqlite);
    bot = await verifiedBotRowOrNull(client, id);
    if (bot) {
      // The SAME two rules `grantShare` applies, through its own helper: a share of the bot's own
      // home project is no share at all, and no share where either side has an outside member.
      homeId = bot.project_id == null ? null : Number(bot.project_id);
      outside = (await outsideMembers(client, pid)).count;
      if (homeId != null) homeOutside = (await outsideMembers(client, homeId)).count;
    }
  } finally { sqlite.close(); }
  if (!bot) {
    return {
      ok: false,
      message: `not approved: the definition of bot ${shownBotId(id)} does not verify `
        + "(see node scripts/cli/bot-def-reapprove.mjs <bot_id> --show)",
    };
  }
  if (homeId === pid) {
    return { ok: false, message: `not approved: project #${pid} is the bot's own project` };
  }
  if (outside > 0) {
    return { ok: false, message: `not approved: project #${pid} has an outside member` };
  }
  if (homeOutside > 0) {
    return { ok: false, message: `not approved: the bot's own project #${homeId} has an outside member` };
  }

  const level = String(row.level);
  const uuid = uuidOf(row);
  try {
    writeLedgerGrant({ projectId: pid, botId: id, level, projectUuid: uuid });
  } catch (err) {
    return { ok: false, message: `not approved: the ledger could not be written (${codeOf(err)})` };
  }
  const name = row.project_name == null ? "" : ` (${safeText(String(row.project_name).slice(0, 80))})`;
  return {
    ok: true,
    message: `recorded: project #${pid}${name} — bot ${shownBotId(id)} at ${level}, bound to uuid ${safeText(uuid)}`,
  };
}

/**
 * Revoke one pair in the ledger: the entry becomes a tombstone, so a row written for it later grants
 * nothing. Works whether or not a row exists.
 * @returns {{ok: true, message: string} | {ok: false, usage?: boolean, message: string}}
 */
export function revokeSharePair({ projectId, botId } = {}) {
  const pid = projectIdOf(projectId);
  if (pid === null) return usageError("give a project id (see --list)");
  const id = botIdOf(botId);
  if (id === null) return usageError("give a bot id (see --list)");
  let hadLive = false;
  try {
    shareLedgerKey(pid, id); // a bot id the ledger cannot key is not a share it could hold
    const before = readBotShareLedger();
    hadLive = Boolean(before.ok && before.doc && before.doc.live[shareLedgerKey(pid, id)]);
    writeLedgerRevoke({ projectId: pid, botId: id });
  } catch (err) {
    return { ok: false, message: `not revoked: the ledger could not be written (${codeOf(err)})` };
  }
  const tail = hadLive ? "the live entry is tombstoned" : "no live entry; the pair is tombstoned";
  return { ok: true, message: `revoked: project #${pid} — bot ${shownBotId(id)} (${tail})` };
}

function mainUsage() {
  process.stderr.write(`${USAGE}\n`);
  return 2;
}

/** Report a refusal (exit 1) or a bad argument (exit 2, with the usage block). */
function refuse(r) {
  process.stderr.write(`${r.message}\n`);
  if (r.usage) process.stderr.write(`${USAGE}\n`);
  return r.usage ? 2 : 1;
}

/** Run the CLI. Returns the exit code: 0 done, 1 refused, 2 bad arguments or the wrong instance. */
export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (cmd === "--help" || cmd === "-h") { process.stderr.write(`${USAGE}\n`); return 0; }
  const shape = { "--list": 0, "--show": 2, "--approve": 3, "--revoke": 2 };
  if (!Object.prototype.hasOwnProperty.call(shape, cmd) || rest.length !== shape[cmd]) return mainUsage();

  let crowHome;
  try { crowHome = resolveCrowHome(); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; }
  if (!crowHome) { process.stderr.write("CROW_HOME could not be resolved (set it to this instance's home)\n"); return 2; }

  // A revoke needs no database: it tombstones a pair in THIS instance's ledger, row or no row.
  if (cmd === "--revoke") {
    const r = revokeSharePair({ projectId: rest[0], botId: rest[1] });
    if (!r.ok) return refuse(r);
    process.stdout.write(`${r.message}\n`);
    return 0;
  }

  const path = dbPath();
  if (!existsSync(path)) { process.stderr.write("crow.db not found for this instance (set CROW_HOME / CROW_DB_PATH)\n"); return 2; }
  const mismatch = dbBelongsToHome(path, crowHome);
  if (mismatch) { process.stderr.write(`${mismatch}\n`); return 2; }

  if (cmd === "--approve") {
    const r = await approveShare({ dbFile: path, projectId: rest[0], botId: rest[1], digest: rest[2] });
    if (!r.ok) return refuse(r);
    process.stdout.write(`${r.message}\n`);
    return 0;
  }

  if (cmd === "--show") {
    const r = await showShare({ dbFile: path, projectId: rest[0], botId: rest[1] });
    if (!r.ok) return refuse(r);
    process.stdout.write(r.lines.join("\n") + "\n");
    return 0;
  }

  const ledger = readBotShareLedger();
  process.stdout.write(
    `crow.db:     ${path}\n`
    + `ledger file: ${botShareLedgerPath()}\n`
    + `era:         ${readBotShareEraState().state}\n`
    + `ledger:      ${ledger.ok ? (ledger.reason === "absent" ? "ok (no file yet)" : "ok") : `unreadable (${ledger.reason || "unknown"})`}\n\n`,
  );
  if (!ledger.ok) {
    process.stdout.write("note: the ledger could not be read, so no row is shown as granted\n\n");
  }
  const rows = listShareStates({ dbFile: path });
  if (!rows.length) { process.stdout.write("no live project shares are stored in this instance\n"); return 0; }
  for (const row of rows) {
    const project = row.project_id == null ? "?" : row.project_id;
    const name = row.project_name == null ? "(no project row)" : safeText(row.project_name);
    const uuid = row.project_uuid == null ? "(none)" : safeText(row.project_uuid);
    const state = row.state === "granted" ? `granted (ledger ${safeText(row.level)})`
      : row.state === "ledger-only" ? `ledger-only (ledger ${safeText(row.level)})`
        : row.state;
    process.stdout.write(
      `project #${project}  ${name}  uuid ${uuid}  bot ${shownBotId(row.bot_id)}  `
      + `row ${safeText(row.row_level ?? "(none)")}  ${state}\n`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`FAIL: ${err && err.message ? err.message : err}\n`);
    process.exitCode = 1;
  });
}