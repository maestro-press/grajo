/**
 * Backlog #58, step 1: the skill audit as code. It reads every skill file (skills/*.md and
 * bundles/<id>/skills/*.md) and every tool Crow publishes, and reports:
 *   - toolNameGaps: a tool name in a skill (frontmatter `tools:`, or a backticked name in the body
 *     that looks like a tool and is no tool's argument name) that no tool has;
 *   - serverNameGaps: a bare server name in `tools:` that is no bundle or core server;
 *   - uncoveredSources: a tool source none of whose tools any skill names;
 *   - duplicateSkillNames: a skill file name that exists more than once (the resolver loads one).
 *
 * The tool list is the published one (published-tool-schemas.js, so it must run inside the
 * scratch test env) plus tools registered in source that it does not build (the gateway's
 * reports, secrets and mail-draft servers), found by scanning for tool registrations.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { collectPublishedToolSchemas } from "./published-tool-schemas.js";

// External MCP servers a skill may name that are neither a bundle nor a core server.
export const EXTERNAL_SERVERS = Object.freeze(["filesystem"]);
const TOOL_REG = /(?:\.tool|registerTool|\btool)\(\s*["']([a-z][a-z0-9_]+)["']/g;
const SKIP_FILE = /(^|\/)(node_modules|vendor)\//;

export function skillFiles(root) {
  const out = [];
  const add = (dir) => { if (existsSync(dir)) for (const f of readdirSync(dir).sort()) if (f.endsWith(".md")) out.push(join(dir, f)); };
  add(join(root, "skills"));
  for (const b of readdirSync(join(root, "bundles")).sort()) add(join(root, "bundles", b, "skills"));
  return out;
}

/** {fm: [...tools entries], body: Set of backticked snake_case names} for one skill file. */
export function parseSkill(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const fm = m ? m[1] : "";
  const body = m ? m[2] : text;
  let tools = [];
  const tm = fm.match(/^tools:[ \t]*(\[[^\]]*\]|(?:\n[ \t]+-[^\n]*)+)/m);
  if (tm) tools = tm[1].startsWith("[") ? [...tm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [...tm[1].matchAll(/-\s+(\S+)/g)].map((x) => x[1]);
  const named = new Set([...body.matchAll(/`([a-z][a-z0-9]*_[a-z0-9_]+)`/g)].map((x) => x[1]));
  return { tools, named };
}

/** Tool names registered in source but missing from the published list, keyed by file. */
function sourceScanTools(root, known) {
  const files = execFileSync("git", ["ls-files", "servers", "bundles", "scripts"], { cwd: root, encoding: "utf8" }).split("\n");
  const out = [];
  for (const f of files) {
    if (!/\.m?js$/.test(f) || SKIP_FILE.test(f)) continue;
    let src; try { src = readFileSync(join(root, f), "utf8"); } catch { continue; }
    for (const [, name] of src.matchAll(TOOL_REG)) if (!known.has(name)) { out.push({ source: `file:${f}`, tool: name }); known.add(name); }
  }
  return out;
}

export async function auditSkills(root) {
  const { entries, failures } = await collectPublishedToolSchemas();
  const tools = entries.filter((e) => !e.source.startsWith("republish:")).map((e) => ({ source: e.source, tool: e.tool }));
  // A backticked argument name (`board_id`, `crow_id`) is not a tool name, even when it looks like one.
  const argNames = new Set(entries.flatMap((e) => Object.keys(e.inputSchema?.properties || {})));
  tools.push(...sourceScanTools(root, new Set(tools.map((t) => t.tool))));
  const names = new Set(tools.map((t) => t.tool));
  const prefixes = new Set([...names].filter((n) => n.includes("_")).map((n) => n.split("_")[0] + "_"));
  const bundles = readdirSync(join(root, "bundles")).filter((b) => existsSync(join(root, "bundles", b, "manifest.json")));
  const coreServers = new Set();
  for (const f of execFileSync("git", ["ls-files", "servers"], { cwd: root, encoding: "utf8" }).split("\n")) {
    if (!f.endsWith("server.js")) continue;
    for (const [, n] of readFileSync(join(root, f), "utf8").matchAll(/name:\s*"(crow-[a-z-]+)"/g)) coreServers.add(n);
  }
  const servers = new Set([...bundles, ...bundles.map((b) => "crow-" + b), ...coreServers, ...EXTERNAL_SERVERS]);

  const toolNameGaps = [], serverNameGaps = [], mentioned = new Set(), byName = new Map();
  for (const path of skillFiles(root)) {
    const file = relative(root, path);
    const { tools: fm, named } = parseSkill(readFileSync(path, "utf8"));
    for (const e of fm) {
      if (e.includes("/")) { const t = e.split("/")[1]; mentioned.add(t); if (!names.has(t)) toolNameGaps.push({ file, name: e, where: "frontmatter" }); }
      else if (e.includes("_")) { mentioned.add(e); if (!names.has(e)) toolNameGaps.push({ file, name: e, where: "frontmatter" }); }
      else if (!servers.has(e)) serverNameGaps.push({ file, name: e });
    }
    for (const n of named) {
      if (![...prefixes].some((p) => n.startsWith(p)) || (argNames.has(n) && !names.has(n))) continue;
      mentioned.add(n);
      if (!names.has(n)) toolNameGaps.push({ file, name: n, where: "body" });
    }
    const base = basename(path);
    byName.set(base, [...(byName.get(base) || []), file]);
  }
  const bySource = new Map();
  for (const t of tools) bySource.set(t.source, [...(bySource.get(t.source) || []), t.tool]);
  const uncoveredSources = [...bySource].filter(([, ts]) => !ts.some((t) => mentioned.has(t))).map(([source, ts]) => ({ source, tools: ts.length })).sort((a, b) => a.source.localeCompare(b.source));
  const duplicateSkillNames = [...byName].filter(([, fs]) => fs.length > 1).map(([name, files]) => ({ name, files }));
  return { failures, toolCount: names.size, toolNameGaps, serverNameGaps, uncoveredSources, duplicateSkillNames };
}
