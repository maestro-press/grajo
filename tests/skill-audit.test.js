/**
 * Backlog #58 step 1: keep the skill audit true. A skill that names a tool no tool has, a tool
 * source no skill teaches, or a skill name that exists twice fails here, unless it is listed in
 * tests/fixtures/skill-audit-known.json with a reason. A listed entry that no longer occurs fails
 * too, so fixing a gap removes its entry and the list never goes stale.
 * Design: crow-engineering specs/2026-11-30-tool-brings-skill-58-design.md.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { auditSkills, parseSkill } from "./helpers/skill-audit.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KNOWN = JSON.parse(readFileSync(new URL("./fixtures/skill-audit-known.json", import.meta.url), "utf8"));
let audit;
before(async () => { audit = await auditSkills(ROOT); });

/** Fresh = found but not listed; stale = listed but not found. */
function compare(found, listed, key) {
  const f = new Set(found.map(key)), l = new Set(listed.map(key));
  return { fresh: [...f].filter((k) => !l.has(k)).sort(), stale: [...l].filter((k) => !f.has(k)).sort() };
}

test("every tool source builds, so the inventory is whole", () => {
  assert.deepEqual(audit.failures.map((f) => f.source), []);
  assert.ok(audit.toolCount > 600, `only ${audit.toolCount} tools found`);
});

test("every tool name a skill gives is a real tool, or is listed as not a tool", () => {
  const { fresh, stale } = compare(audit.toolNameGaps, KNOWN.tool_names, (x) => `${x.file} | ${x.name}`);
  assert.deepEqual(fresh, [], "these skills name a tool that does not exist: fix the name, or list it with its reason");
  assert.deepEqual(stale, [], "these known entries no longer occur: remove them from the fixture");
});

test("every bare server name in a skill's tools: line is a bundle, a core server or a listed external one", () => {
  assert.deepEqual(audit.serverNameGaps.map((x) => `${x.file} | ${x.name}`), []);
});

test("every tool source has a skill that names one of its tools, or is listed as a gap", () => {
  const { fresh, stale } = compare(audit.uncoveredSources, KNOWN.uncovered_sources, (x) => x.source);
  assert.deepEqual(fresh, [], "no skill names any tool of these sources: add a skill, or list the source with its reason");
  assert.deepEqual(stale, [], "these sources now have a skill: remove them from the fixture");
});

test("no skill file name exists twice, or the pair is listed", () => {
  const { fresh, stale } = compare(audit.duplicateSkillNames, KNOWN.duplicate_names, (x) => x.name);
  assert.deepEqual(fresh, [], "two skills share a name; the resolver loads only one");
  assert.deepEqual(stale, [], "these duplicates are resolved: remove them from the fixture");
});

test("each fixture entry carries a kind and a reason", () => {
  for (const [list, kinds] of [["tool_names", ["not_a_tool"]], ["uncovered_sources", ["gap", "taught_in_prompt"]], ["duplicate_names", ["gap"]]]) {
    for (const k of KNOWN[list]) {
      assert.ok(kinds.includes(k.kind), `${list}: ${JSON.stringify(k)}`);
      assert.ok(typeof k.reason === "string" && k.reason.trim(), `${list}: ${JSON.stringify(k)}`);
    }
  }
});

test("the parser reads both tools: spellings and ignores prose", () => {
  const list = parseSkill("---\nname: x\ntools:\n  - crow-memory\n  - crow-projects/crow_add_source\n---\nUse `crow_store_memory` and `x` here.");
  assert.deepEqual(list.tools, ["crow-memory", "crow-projects/crow_add_source"]);
  assert.deepEqual([...list.named], ["crow_store_memory"]);
  const inline = parseSkill('---\nname: y\ntools: ["artifact_create", "artifact_get"]\n---\nbody');
  assert.deepEqual(inline.tools, ["artifact_create", "artifact_get"]);
});
