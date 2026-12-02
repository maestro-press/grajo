// Local events skill (Tasks 1–2): the skill file itself, its routing row in
// skills/superpowers.md and the crow.md skills_reference seed, the generated
// docs index, and the voice hand-off summary a bot asking for it gets.
//
// The body facts pinned here are the ones a wrong answer depends on: the
// browser-first strategy (crow_browser_navigate, never a command-line fetch),
// the one question about a missing place, and the ZIP placeholder the answer
// example must use (a real ZIP in a skill would be a location leak).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { resolveSkill } from "../scripts/pi-bots/skill_resolver.mjs";
import { normalizeSkillName } from "../scripts/pi-bots/skill_proposals.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const FILE = "skills/local-events.md";
const SKILL = () => read(FILE);
/** The body after the frontmatter (the frontmatter carries the same words in its description). */
const bodyOf = (text) => text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
const frontmatter = (text) => text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1] || "";
const fmScalar = (text, key) => (frontmatter(text).match(new RegExp(`^${key}:\\s*(.+)$`, "m")) || [])[1]?.trim();

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function freshSeed() {
  const dir = mkdtempSync(join(tmpdir(), "local-events-skill-"));
  dirs.push(dir);
  execFileSync(process.execPath, ["scripts/init-db.js"], {
    env: { ...process.env, CROW_DATA_DIR: dir },
    stdio: "pipe",
    cwd: ROOT,
  });
  return createClient({ url: "file:" + join(dir, "crow.db") });
}

test("the frontmatter name is the file name and passes the skill-name rule", () => {
  const text = SKILL();
  const name = fmScalar(text, "name");
  assert.equal(name, "local-events");
  assert.equal(normalizeSkillName(name), "local-events");
  assert.equal(name + ".md", FILE.split("/").pop());
  // The description is the owner-approved wording, verbatim.
  assert.equal(
    fmScalar(text, "description"),
    "Finds movie showtimes, concerts, local events and a venue's opening hours from the venue's own page, with the date, time zone and source on every time.",
  );
});

test("resolveSkill resolves local-events from the repo skills dir", () => {
  const r = resolveSkill("local-events");
  assert.ok(r, "local-events resolves");
  assert.equal(r.name, "local-events");
  assert.ok(r.path.endsWith(join("skills", "local-events.md")), r.path);
  assert.equal(r.text, SKILL());
});

test("the superpowers trigger table routes local events to the skill", () => {
  const sp = read("skills/superpowers.md");
  const row = sp.split("\n").find((l) => l.startsWith('| "showtimes"'));
  assert.ok(row, "a showtimes row exists");
  for (const trigger of ['"showtimes"', '"what\'s playing"', '"movie times"', '"concerts near"', '"events this weekend"',
    '"what\'s on tonight"', '"cartelera"', '"horarios de cine"', '"qué hay hoy"', '"eventos cerca"']) {
    assert.ok(row.includes(trigger), `row carries ${trigger}: ${row}`);
  }
  assert.ok(row.includes("| local-events |"), row);
  assert.ok(row.includes("crow-browser") && row.includes("brave-search"), row);
});

test("docs/skills/index.md lists local-events as a platform skill", () => {
  const index = read("docs/skills/index.md");
  const platform = index.slice(index.indexOf("## Platform Skills"), index.indexOf("## Integration Skills"));
  const desc = fmScalar(SKILL(), "description");
  const row = `| **Local Events** | \`local-events.md\` | ${desc} |`;
  assert.ok(platform.includes(row), "the generated platform row is current");
  // sync-skills sorts rows by display name: between Ideation and Network Setup.
  assert.ok(platform.indexOf("| **Ideation** |") < platform.indexOf(row), "sorted after Ideation");
  assert.ok(platform.indexOf(row) < platform.indexOf("| **Network Setup** |"), "sorted before Network Setup");
});

test("a fresh init-db seed's skills_reference names local-events", async () => {
  const db = freshSeed();
  const { rows } = await db.execute({
    sql: "SELECT content FROM crow_context WHERE section_key = 'skills_reference'",
    args: [],
  });
  assert.equal(rows.length, 1);
  assert.ok(rows[0].content.includes("| local-events |"), rows[0].content);
});

test("the body teaches the browser-first place lookup", () => {
  const body = bodyOf(SKILL());
  for (const word of ["brave_local_search", "crow_browser_navigate", "Which city or ZIP should I look in?",
    "from a search snippet, not checked", "Source:"]) {
    assert.ok(body.includes(word), `body mentions ${word}`);
  }
  // A cinema listing is JavaScript: never a command-line fetch.
  assert.ok(!/\bcurl\b/i.test(body), "body never offers curl");
});

test("every 5-digit number in the body is the ZIP placeholder", () => {
  const body = bodyOf(SKILL());
  // The body quotes the approved spec text, so today it carries no ZIP at all;
  // this bites the day a real one is pasted in. A ZIP that does appear must be 00000.
  const numbers = [...body.matchAll(/(?<!\d)\d{5}(?!\d)/g)].map((m) => m[0]);
  for (const n of numbers) assert.equal(n, "00000");
});

test("a bot asking for local-events reads it in its voice hand-off summary", async () => {
  const { botCapabilitySummary } = await import("../servers/gateway/voice/bot-summaries.js");
  const s = botCapabilitySummary({
    bot_id: "b",
    display_name: "B",
    definition: JSON.stringify({ skills: ["local-events"] }),
    project_id: 1,
  });
  assert.ok(s.includes("skills: local-events"), s);
  assert.ok(s.length <= 160, String(s.length));
});