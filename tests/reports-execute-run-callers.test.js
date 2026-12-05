// Static check: the run engine's `executeRun` takes who asked for a run from its CALLER's memory, never
// from the bot-writable `report_runs` row, so every production call site must pass that fourth argument,
// and the scheduler hook must never pass a fallback for it. Tests go through tests/helpers/run-with-expected.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = new URL("..", import.meta.url).pathname;
const ROOTS = ["servers", "scripts", "bundles"];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) walk(path, out);
    else if (/\.(m?js)$/.test(name)) out.push(path);
  }
  return out;
}

/** Each `name(` call's top-level argument texts (strings and comments are not special-cased: the
 * files this scans call executeRun with plain expressions). */
function callsOf(source, name) {
  const calls = [];
  const re = new RegExp(`(?<![\\w.$])${name}\\(`, "g");
  let m;
  while ((m = re.exec(source))) {
    // Skip the definition itself.
    const before = source.slice(Math.max(0, m.index - 20), m.index);
    if (/function\s*$/.test(before)) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    let start = i;
    const args = [];
    for (; i < source.length && depth > 0; i += 1) {
      const c = source[i];
      if (c === "(" || c === "[" || c === "{") depth += 1;
      else if (c === ")" || c === "]" || c === "}") {
        depth -= 1;
        if (depth === 0) args.push(source.slice(start, i).trim());
      } else if (c === "," && depth === 1) {
        args.push(source.slice(start, i).trim());
        start = i + 1;
      }
    }
    calls.push({ index: m.index, args: args.filter((a) => a !== "") });
  }
  return calls;
}

const reportsEngineUsers = ROOTS.flatMap((root) => walk(join(REPO, root)))
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ source }) => /import\s*\{[^}]*\bexecuteRun\b[^}]*\}\s*from\s*"[^"]*reports\/run\.js"|from\s*"\.\/run\.js"/.test(source)
    && /\bexecuteRun\b/.test(source));

test("every production executeRun call passes who asked, and never a fallback for it", () => {
  const sites = [];
  for (const { path, source } of reportsEngineUsers) {
    if (path.endsWith("servers/gateway/reports/run.js")) continue;
    for (const call of callsOf(source, "executeRun")) sites.push({ file: relative(REPO, path), ...call });
  }
  assert.ok(sites.length >= 1, "the scheduler hook calls executeRun");
  for (const site of sites) {
    assert.equal(site.args.length, 4, `${site.file}: executeRun needs (db, deps, runId, expected)`);
    const expected = site.args[3];
    assert.doesNotMatch(expected, /\?\?\s*null|\|\|\s*null|^null$|^undefined$/,
      `${site.file}: the expected run identity has no fallback`);
  }
});

test("every scheduler-hook enqueue carries the run identity it knows", () => {
  const path = join(REPO, "servers/gateway/reports/schedule-hook.js");
  const source = readFileSync(path, "utf8");
  const calls = callsOf(source, "enqueue");
  assert.ok(calls.length >= 4);
  for (const call of calls) {
    assert.equal(call.args.length, 1);
    assert.match(call.args[0], /\bexpected:\s*\{\s*trigger:/, `enqueue(${call.args[0].slice(0, 60)}…) names its expected identity`);
  }
});
