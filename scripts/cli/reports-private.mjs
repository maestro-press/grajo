#!/usr/bin/env node
/**
 * `reports-private` — mark projects "private reports only", or show / clear that list.
 *
 * A report of a listed project can never be reached through the public artifact listener (no public
 * link is minted, existing ones stop resolving) and its email carries titles and severity only; its
 * delivery mode is limited to email_link and crow_only, and every recipient to tier c.
 *
 * The list is <CROW_HOME>/secrets/reports-private-projects.json (servers/shared/reports-private-scope.js),
 * NOT crow.db: a contained bot can write crow.db. This CLI reads crow.db only to check that each slug
 * is an active project, and never writes it.
 *
 * Usage (run in this instance's own environment: CROW_HOME and the gateway's CROW_DATA_DIR/CROW_DB_PATH):
 *   node scripts/cli/reports-private.mjs list
 *   node scripts/cli/reports-private.mjs set <slug,slug,...>    (replaces the list; unknown slugs refused)
 *   node scripts/cli/reports-private.mjs clear
 */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolveCrowHome } from "../../servers/shared/crow-home.js";
import { createDbClient } from "../../servers/db.js";
import { ACTIVE_PROJECT_WHERE } from "../../servers/shared/shell-items.js";
import { readReportsPrivateProjects, reportsPrivatePath } from "../../servers/shared/reports-private-scope.js";

const USAGE = `Usage:
  node scripts/cli/reports-private.mjs list
  node scripts/cli/reports-private.mjs set <slug,slug,...>
  node scripts/cli/reports-private.mjs clear`;

/** The secrets directory, created 0700 when absent and refused when it is anything but a 0700 real dir of ours. */
function ensureSecretsDir(home) {
  const dir = join(home, "secrets");
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (!err || err.code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("the secrets directory is not a real directory");
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new Error("the secrets directory is not owned by this user");
  if ((Number(st.mode) & 0o777) !== 0o700) throw new Error("the secrets directory is not mode 0700");
  return dir;
}

function writeAtomic(home, projects) {
  const dir = ensureSecretsDir(home);
  const target = reportsPrivatePath(home);
  const tmp = join(dir, `.reports-private-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ projects }, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  const dfd = openSync(dir, "r");
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

export async function main({
  argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, createDb = createDbClient,
} = {}) {
  const out = (s) => stdout.write(s);
  const fail = (s) => { stderr.write(`${s}\n`); return 1; };
  if (argv.includes("--help") || argv.includes("-h")) { out(`${USAGE}\n`); return 0; }
  const home = resolveCrowHome();
  const [verb, arg, ...rest] = argv;

  if (verb === "list" && arg === undefined) {
    const state = readReportsPrivateProjects({ crowHome: home });
    if (state.fault) {
      stderr.write(`the private-reports list is UNUSABLE (${state.fault}); every project is treated as private; run set again to rewrite it\n`);
      return 2;
    }
    for (const slug of state.slugs) out(`${slug}\n`);
    for (const e of state.entries) if (!e.slug) out(`id ${e.id} ${e.uuid}\n`);
    return 0;
  }

  if (verb === "clear" && arg === undefined) {
    try {
      unlinkSync(reportsPrivatePath(home));
    } catch (err) {
      if (!err || err.code !== "ENOENT") return fail(`could not clear the list (${(err && err.code) || "error"})`);
    }
    out("cleared: no project is private-only\n");
    return 0;
  }

  if (verb === "set" && arg && rest.length === 0) {
    const slugs = [...new Set(arg.split(",").map((s) => s.trim()).filter(Boolean))];
    if (!slugs.length) return fail(`give at least one slug\n${USAGE}`);
    const db = createDb();
    const projects = [];
    try {
      for (const slug of slugs) {
        const { rows } = await db.execute({
          sql: `SELECT id, uuid, slug FROM project_spaces WHERE slug = ? AND ${ACTIVE_PROJECT_WHERE}`,
          args: [slug],
        });
        if (!rows.length) return fail(`not an active project: ${slug}; nothing was written`);
        // The immutable id and uuid are recorded too: a renamed slug must not free a project.
        projects.push({ id: Number(rows[0].id), uuid: String(rows[0].uuid || ""), slug: String(rows[0].slug) });
      }
    } finally {
      try { db.close?.(); } catch { /* gone */ }
    }
    try {
      writeAtomic(home, projects);
    } catch (err) {
      return fail(`could not write the list (${err && err.message ? err.message : "error"})`);
    }
    out(`private-only: ${slugs.join(", ")}\n`);
    return 0;
  }

  return fail(USAGE);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().then((code) => process.exit(code), (err) => { process.stderr.write(`${err && err.message ? err.message : err}\n`); process.exit(1); });
}
