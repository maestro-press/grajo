#!/usr/bin/env node
/**
 * `report-step-state` — the operator's way to read, seed or clear one custom step's stored state.
 *
 * A custom step that compares this run with the last (a diff of this week's listings against last
 * week's) keeps its state under one `report_state` key per custom block, `step_state:<block id>`
 * (servers/gateway/reports/step-state.js). Only a scheduled run writes it. This CLI is the owner's path
 * for the one thing a run cannot do: seeding the baseline before the first scheduled run (a migration
 * seeds last week's listings).
 *
 * Usage (run in the instance's own environment: CROW_HOME / CROW_DATA_DIR decide which crow.db):
 *   node scripts/cli/report-step-state.js <report_id> <block_id> --show
 *   node scripts/cli/report-step-state.js <report_id> <block_id> --seed <file.json>
 *   node scripts/cli/report-step-state.js <report_id> <block_id> --clear
 *
 * The report must exist and <block_id> must be a `custom` block in its CURRENT recipe. A seed is a JSON
 * object (what a step's `state` is) within the same byte cap a step's own output has. Exit codes: 0 ok,
 * 1 bad input or a failure.
 */
import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { createDbClient } from "../../servers/db.js";
import { resolveInstanceDataDir } from "../../servers/shared/crow-home.js";
import { getReport, getState, setState } from "../../servers/gateway/reports/store.js";
import {
  MAX_STEP_STATE_BYTES, checkedStateJson, stepStateKey,
} from "../../servers/gateway/reports/step-state.js";

const USAGE = `Usage:
  node scripts/cli/report-step-state.js <report_id> <block_id> --show
  node scripts/cli/report-step-state.js <report_id> <block_id> --seed <file.json>
  node scripts/cli/report-step-state.js <report_id> <block_id> --clear`;

function parse(argv) {
  const [reportId, blockId, flag, file, ...rest] = argv;
  if (!reportId || !blockId || reportId.startsWith("--") || blockId.startsWith("--")) {
    return { error: "give a report id, a block id and one action" };
  }
  if (flag === "--show" || flag === "--clear") {
    if (file !== undefined) return { error: `${flag} takes no argument` };
    return { reportId, blockId, act: flag.slice(2) };
  }
  if (flag === "--seed") {
    if (!file || rest.length) return { error: "--seed takes exactly one file" };
    return { reportId, blockId, act: "seed", file };
  }
  return { error: "give exactly one of --show, --seed <file.json>, --clear" };
}

/** Is `blockId` a custom block in the report's current head recipe? */
function isCustomBlock(report, blockId) {
  let recipe;
  try { recipe = JSON.parse(report.recipe_json); } catch { return false; }
  const blocks = Array.isArray(recipe?.blocks) ? recipe.blocks : [];
  return blocks.some((b) => b != null && b.id === blockId && b.type === "custom");
}

/**
 * Run the CLI. `env` and the streams are test seams. Returns the exit code.
 */
export async function main({ argv = process.argv.slice(2), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const out = (s) => stdout.write(s);
  const fail = (s) => { stderr.write(`${s}\n`); return 1; };
  const args = parse(argv);
  if (args.error) return fail(`${args.error}\n${USAGE}`);

  // A seed is read and checked before the database is opened: a bad file touches nothing.
  let seed;
  if (args.act === "seed") {
    let text;
    try { text = readFileSync(args.file, "utf8"); } catch { return fail(`cannot read ${args.file}`); }
    try { seed = JSON.parse(text); } catch { return fail("the seed file is not valid JSON"); }
    if (seed == null || typeof seed !== "object" || Array.isArray(seed)) {
      return fail("the seed must be a JSON object");
    }
    if (checkedStateJson(seed) === null) {
      return fail(`the seed cannot be stored: it must be plain JSON of at most ${MAX_STEP_STATE_BYTES} bytes`);
    }
  }

  const dbPath = env.CROW_DB_PATH || resolvePath(resolveInstanceDataDir(env), "crow.db");
  try { statSync(dbPath); } catch { return fail(`cannot read the database at ${dbPath}`); }

  const keys = ["CROW_HOME", "CROW_DATA_DIR", "CROW_DB_PATH"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
  let db;
  try {
    db = createDbClient(dbPath);
    const report = await getReport(db, args.reportId);
    if (!report) return fail(`no report ${JSON.stringify(args.reportId.slice(0, 40))}`);
    if (!isCustomBlock(report, args.blockId)) {
      return fail(`${JSON.stringify(args.blockId.slice(0, 40))} is not a custom block in this report's current recipe`);
    }
    const key = stepStateKey(args.blockId);
    if (args.act === "show") {
      const value = await getState(db, report.id, key);
      out(value === null ? "no state stored\n" : `${JSON.stringify(value, null, 2)}\n`);
      return 0;
    }
    if (args.act === "seed") {
      await setState(db, report.id, key, seed);
      out(`seeded ${key}\n`);
      return 0;
    }
    await db.execute({ sql: "DELETE FROM report_state WHERE report_id = ? AND key = ?", args: [report.id, key] });
    out(`cleared ${key}\n`);
    return 0;
  } catch (err) {
    return fail(`report-step-state failed: ${err?.code || "error"}`);
  } finally {
    try { db?.close?.(); } catch { /* closed */ }
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (err) => { console.error(err?.message || err); process.exit(1); });
}
