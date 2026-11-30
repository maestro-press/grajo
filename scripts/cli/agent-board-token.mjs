#!/usr/bin/env node
/**
 * `agent-board-token` — mint, revoke or inspect the AGENT board token: the bearer a trusted AI
 * session of the owner's uses on /board/mcp (it is not a bot's token and not the owner's full
 * local token; see servers/gateway/board-mcp.js for what it may do).
 *
 * Usage (run in this instance's own environment: CROW_HOME, CROW_DATA_DIR / CROW_DB_PATH):
 *   node scripts/cli/agent-board-token.mjs mint        writes <CROW_HOME>/secrets/agent-board-token (0600)
 *   node scripts/cli/agent-board-token.mjs revoke      deletes the verifier and the file
 *   node scripts/cli/agent-board-token.mjs show-meta   created time and present/absent
 *   node scripts/cli/agent-board-token.mjs projects             print the project slugs in scope
 *   node scripts/cli/agent-board-token.mjs projects set a,b    set them (each must be an active project)
 *   node scripts/cli/agent-board-token.mjs projects clear       no projects
 *
 * It NEVER prints the token: `mint` prints only "minted". The token is minted on demand here and
 * never at gateway boot. The projects an agent may see are the slugs in
 * <CROW_HOME>/secrets/agent-board-projects.json (an owner file outside crow.db, which a bot can
 * write); a missing file means none.
 */
import { statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { createDbClient } from "../../servers/db.js";
import { resolveCrowHome, resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { activeProjectWhere } from "../../servers/shared/shell-items.js";
import {
  readAgentBoardProjects, writeAgentBoardProjects, clearAgentBoardProjects, isValidScopeSlug,
} from "../../servers/shared/agent-board-scope.js";
import {
  generateAgentBoardToken, revokeAgentBoardToken, getAgentBoardTokenMeta,
} from "../../servers/gateway/local-token.js";

const USAGE = `Usage:
  node scripts/cli/agent-board-token.mjs mint
  node scripts/cli/agent-board-token.mjs revoke
  node scripts/cli/agent-board-token.mjs show-meta
  node scripts/cli/agent-board-token.mjs projects [set <slug,slug> | clear]`;

const ACTS = new Set(["mint", "revoke", "show-meta"]);

/** Run the CLI. `env` and the streams are test seams. Returns the exit code. */
export async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = (s) => stdout.write(s);
  const fail = (s) => { stderr.write(`${s}\n`); return 1; };
  const isProjects = argv[0] === "projects" && (argv.length === 1 || (argv.length === 2 && argv[1] === "clear") || (argv.length === 3 && argv[1] === "set"));
  if (!isProjects && (argv.length !== 1 || !ACTS.has(argv[0]))) return fail(`give one of mint, revoke, show-meta, projects\n${USAGE}`);
  const act = argv[0];
  const dbPath = env.CROW_DB_PATH || resolvePath(resolveInstanceDataDir(env), "crow.db");
  try { statSync(dbPath); } catch { return fail(`cannot read the database at ${dbPath}`); }

  // The Crow home, data dir and instance id resolve from process.env; apply ours for the call.
  const keys = ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  let db;
  try {
    db = createDbClient(dbPath);
    if (act === "projects") {
      const home = resolveCrowHome();
      if (argv.length === 1) {
        const list = readAgentBoardProjects(home);
        out(list.length ? `${list.map((e) => e.slug).join("\n")}\n` : "none\n");
      } else if (argv[1] === "clear") {
        clearAgentBoardProjects(home);
        out("cleared\n");
      } else {
        const slugs = [...new Set(argv[2].split(",").map((x) => x.trim()).filter(Boolean))];
        if (!slugs.length || !slugs.every(isValidScopeSlug)) return fail("give one or more project slugs, comma separated; nothing was written");
        const found = new Map((await db.execute({
          sql: `SELECT id, uuid, slug FROM project_spaces WHERE ${activeProjectWhere()} AND slug IN (${slugs.map(() => "?").join(",")})`,
          args: slugs,
        })).rows.map((r) => [String(r.slug), { id: Number(r.id), uuid: r.uuid == null ? null : String(r.uuid), slug: String(r.slug) }]));
        const unknown = slugs.filter((x) => !found.has(x));
        if (unknown.length) return fail(`not an active project: ${unknown.join(", ")}; nothing was written`);
        // Record id + uuid + slug: the gateway accepts a project only while all three still match.
        writeAgentBoardProjects(home, slugs.map((x) => found.get(x)));
        out(`set: ${slugs.join(", ")}\n`);
      }
    } else if (act === "mint") {
      await generateAgentBoardToken(db); // the raw value goes to its 0600 file only, never to output
      out("minted\n");
    } else if (act === "revoke") {
      await revokeAgentBoardToken(db);
      out("revoked\n");
    } else {
      const meta = await getAgentBoardTokenMeta(db);
      out(meta.present ? `present\ncreated: ${meta.createdAt || "unknown"}\n` : "absent\n");
    }
    return 0;
  } catch (err) {
    if (err && err.code === "agent_token_file_foreign") {
      return fail(`refusing to mint: a file already exists at ${err.path} and it is not this instance's agent token. Look at it, remove it yourself if it is not wanted, then mint again.`);
    }
    return fail(`agent-board-token failed: ${err?.code || "error"}`);
  } finally {
    try { db?.close?.(); } catch { /* closed */ }
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (err) => { console.error(err?.message || err); process.exit(1); });
}
