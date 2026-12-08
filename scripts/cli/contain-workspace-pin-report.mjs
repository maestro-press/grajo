#!/usr/bin/env node
/**
 * `contain-workspace-pin-report` — the ROLLOUT CHECK for #95 PR 0 (the workspace pin on EVERY contain
 * bind). READ-ONLY: it opens crow.db read-only, reads the pin store, and prints one line per bot.
 * It writes nothing, anywhere, and always exits 0.
 *
 * RUN IT ON CROW, R4 AND THE HOUSEHOLD INSTANCE BEFORE DEPLOY. Crow had 22 workspaces under projects/
 * (6 empty) and R4 had 1 when this was written; a bot listed as `refused` here is one the new rule
 * would refuse to spawn after the deploy, and the fix is the re-pin command printed at the end (or,
 * for a workspace that is genuinely elsewhere, an operator decision about that project's folder).
 *
 * What it judges is EXACTLY what a contained spawn judges (scripts/pi-bots/pi_contain.mjs
 * judgeWorkspaceBind — the same function the plan calls, so this report can never drift from the
 * refusal):
 *   - a bot -> its `pi_bot_defs.project_id` -> that project's `project_spaces.workspace_dir`, which is
 *     how the bridge resolves the workspace it binds (bridge.mjs containInputs);
 *   - the workspace's REAL path must be strictly below the REAL `<data>/projects/`;
 *   - it must sit INSIDE a project folder, never at one and never above one or `<CROW_HOME>`;
 *   - it must EQUAL the project's pin in `<CROW_HOME>/secrets/project-workspaces.json`.
 * A project with no pin is refused by the new rule, and that is what this prints.
 *
 * Usage (in this instance's own environment: CROW_HOME, and CROW_DB_PATH/CROW_DATA_DIR as the gateway
 * has them):
 *   node scripts/cli/contain-workspace-pin-report.mjs
 *   node scripts/cli/contain-workspace-pin-report.mjs --json
 *
 * Per bot it prints: bot id, project slug, and `ok` or the reason the new rule would refuse
 * (`no pin`, `differs from pin`, `not under projects/`, `above a project or CROW_HOME`).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { readWorkspacePin } from "../../servers/shared/project-workspace-pins.js";
import { judgeWorkspaceBind, WORKSPACE_REPIN_COMMAND } from "../pi-bots/pi_contain.mjs";

const USAGE = `Usage:
  node scripts/cli/contain-workspace-pin-report.mjs [--json]`;

/** Text from crow.db is bot-writable: printable ASCII only, everything else escaped. */
function safeText(v) {
  return String(v).replace(/[^\x20-\x7e]/gu, (c) => {
    const cp = c.codePointAt(0);
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, "0")}`;
  });
}

/** The short reason the report prints, per judge answer. */
const REASONS = {
  "not-under-projects": "not under projects/",
  "above-a-project": "above a project or CROW_HOME",
  "no-pin": "no pin",
  "differs-from-pin": "differs from pin",
};

/** This instance's crow.db, the way the other CLIs resolve it. */
export function crowDbPath(env = process.env) {
  if (env.CROW_DB_PATH) return env.CROW_DB_PATH;
  return join(resolveInstanceDataDir(env), "crow.db");
}

/**
 * The report, as data. Pure apart from reading: the DB is opened READ-ONLY, the pins file is only
 * read, and nothing is created, repaired or written.
 *
 * @param {{dbFile?: string, crowHome?: string, dataDir?: string}} [o]
 * @returns {Array<{bot_id: string, display_name: string|null, project_id: number|null,
 *   slug: string|null, workspace_dir: string|null, status: "ok"|"refused"|"skipped",
 *   reason: string|null, message: string|null}>}
 */
export function buildReport({ dbFile, crowHome, dataDir } = {}) {
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const bots = db.prepare("SELECT bot_id, display_name, project_id FROM pi_bot_defs WHERE enabled = 1 ORDER BY bot_id").all();
    const spaceOf = db.prepare("SELECT id, slug, workspace_dir, archived_at FROM project_spaces WHERE id = ?");
    const out = [];
    for (const bot of bots) {
      const row = {
        bot_id: String(bot.bot_id ?? ""), display_name: bot.display_name == null ? null : String(bot.display_name),
        project_id: bot.project_id == null ? null : Number(bot.project_id),
        slug: null, workspace_dir: null, status: "skipped", reason: null, message: null,
      };
      if (row.project_id == null) { out.push(row); continue; } // no project: no workspace bind
      let space = null;
      try { space = spaceOf.get(row.project_id) || null; } catch { space = null; }
      if (space) row.slug = space.slug == null ? null : String(space.slug);
      if (!space || space.archived_at) { out.push(row); continue; } // the bridge binds no workspace here
      row.workspace_dir = space.workspace_dir == null ? null : String(space.workspace_dir);
      if (!row.workspace_dir) { out.push(row); continue; }
      const j = judgeWorkspaceBind({
        workspaceDir: row.workspace_dir,
        workspacePin: readWorkspacePin(row.project_id, { crowHome }),
        dataDir, crowHome,
      });
      if (j.ok) {
        // "missing" is the folder simply not being there: the plan binds nothing, so nothing runs
        // from it. It is not a refusal, and it is worth saying which of the two it is.
        row.status = j.reason === "missing" ? "skipped" : "ok";
        row.reason = j.reason === "missing" ? "workspace folder not found" : null;
        out.push(row);
        continue;
      }
      row.status = "refused";
      row.reason = REASONS[j.reason] || j.reason;
      row.message = j.message;
      out.push(row);
    }
    return out;
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

export function main({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const out = (s) => stdout.write(s);
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }
  const json = argv.includes("--json");
  let crowHome = env.CROW_HOME || null;
  try { crowHome = resolveCrowHome(env); } catch { /* left null: the pins read answers "no home" */ }
  const dbFile = crowDbPath(env);
  if (!existsSync(dbFile)) {
    stderr.write(`crow.db not found for this instance (${dbFile}); set CROW_HOME / CROW_DB_PATH\n`);
    return 0;
  }
  let rows;
  try {
    rows = buildReport({ dbFile, crowHome, dataDir: dirname(dbFile) });
  } catch (err) {
    stderr.write(`crow.db could not be read (${(err && err.message) || "error"}); nothing was written\n`);
    return 0;
  }
  if (json) {
    out(JSON.stringify({ crow_home: crowHome, data_dir: dirname(dbFile), bots: rows }, null, 2) + "\n");
    return 0;
  }
  const refused = rows.filter((r) => r.status === "refused");
  out(`crow.db:  ${dbFile}\npins:     ${crowHome ? join(crowHome, "secrets", "project-workspaces.json") : "(no Crow home)"}\n\n`);
  for (const r of rows) {
    const slug = r.slug === null ? "-" : safeText(r.slug);
    const verdict = r.status === "refused" ? `refused: ${r.reason}` : r.status === "ok" ? "ok" : `skipped (${r.reason || "no project workspace"})`;
    out(`${safeText(r.bot_id)}\t${slug}\t${verdict}\n`);
  }
  out(`\n${rows.length} enabled bot(s): ${rows.filter((r) => r.status === "ok").length} ok, ${rows.filter((r) => r.status === "skipped").length} skipped, ${refused.length} refused by the new rule\n`);
  if (refused.length) {
    out(`\nRe-pin a project whose folder is right: ${WORKSPACE_REPIN_COMMAND} <project_id> --yes\n`
      + `(a pin that already exists is replaced only with --replace)\n`);
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main();
}