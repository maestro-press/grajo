/**
 * ONE writer for `bot_jobs` rows — a source guard (S26), modelled on tests/bot-def-single-writer.test.js.
 *
 * A `bot_jobs` row decides whose turn a job is (`principal`), which bot runs it, what it does
 * (`goal`) and where its output goes (`deliver_to`), and a contained bot has crow.db bound
 * read-write. So every row carries a keyed MAC over that tuple plus a generation kept outside
 * crow.db (servers/shared/bot-job-seal.js), and the runner claims only a row whose MAC verifies.
 * A literal INSERT anywhere else would write a row with no MAC: refused at claim on a converted box,
 * so the job silently never runs — or, worse, a writer that "fixes" that by skipping the check.
 *
 * So the INSERT lives in ONE place: `servers/shared/bot-job-seal.js` (`insertBotJob`,
 * `insertBotJobSync`, `botJobInsertStatement`), reached from bot-loadable code through the
 * import-free seam `servers/shared/bot-job-seam.js`. An UPDATE that sets a MAC-covered column is
 * allowed only in the seal module and the boot converter, which re-seals in the same statement.
 * Status/attempts/result/worker updates are outside the MAC and stay free.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set(["node_modules", ".git", "test", "tests", "__tests__"]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) out.push(path);
  }
  return out;
}

/** Comments blanked (strings kept): a prose mention of a statement is not a writer. */
function code(src) {
  let out = "";
  let i = 0;
  let mode = null;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (mode === null) {
      if (c === "/" && next === "/") { mode = "line"; out += "  "; i += 2; continue; }
      if (c === "/" && next === "*") { mode = "block"; out += "  "; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") mode = c;
      out += c;
      i += 1;
      continue;
    }
    if (mode === "line") { if (c === "\n") { mode = null; out += c; } else out += " "; i += 1; continue; }
    if (mode === "block") {
      if (c === "*" && next === "/") { mode = null; out += "  "; i += 2; continue; }
      out += c === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    out += c;
    if (c === "\\") { out += next ?? ""; i += 2; continue; }
    if (c === mode) mode = null;
    i += 1;
  }
  return out;
}

/** A literal INSERT / REPLACE into bot_jobs (any quoting). */
const INSERTER = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO)\s+["'`]?bot_jobs\b/i;
/** `UPDATE bot_jobs SET <assignments>` — the assignments, up to WHERE / RETURNING / the end of a double- or backtick-quoted
 * JS string (SQL literals inside use single quotes, so they never end the match early). */
const UPDATER = /\bUPDATE\s+["'`]?bot_jobs["'`]?\s+SET\s+([\s\S]*?)(?:\bWHERE\b|\bRETURNING\b|["`])/gi;
/** The columns inside the MAC (servers/shared/bot-job-seal.js canonicalBotJob), plus the seal itself. */
const COVERED = ["job_id", "bot_id", "principal", "goal", "deliver_to", "source", "schedule_id", "card_id",
  "card_action", "escalate", "created_at", "job_mac", "job_generation"];

const INSERT_ALLOWED = Object.freeze({
  "servers/shared/bot-job-seal.js": "the one writer: it plans the generation, computes the MAC and INSERTs the sealed row in one statement.",
});
const COVERED_UPDATE_ALLOWED = Object.freeze({
  "servers/shared/bot-job-seal.js": "the one writer.",
  "servers/gateway/boot/bot-job-mac.js": "the pre-listen converter's one immediate transaction: it seals legacy rows (job_mac + job_generation in the same statement) before the era begins.",
});

function files() {
  return [...walk(join(ROOT, "servers")), ...walk(join(ROOT, "scripts")), ...walk(join(ROOT, "bundles"))];
}

test("no literal bot_jobs INSERT outside the seal module", () => {
  const offenders = [];
  for (const file of files()) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (Object.prototype.hasOwnProperty.call(INSERT_ALLOWED, rel)) continue;
    const src = code(readFileSync(file, "utf8"));
    const m = INSERTER.exec(src);
    if (!m) continue;
    const line = src.slice(0, m.index).split("\n").length;
    offenders.push(`${rel}:${line}: ${src.split("\n")[line - 1].trim().slice(0, 120)}`);
  }
  assert.deepEqual(offenders, [],
    "a bot_jobs row is sealed (servers/shared/bot-job-seal.js): insert it with insertBotJob / insertBotJobSync / "
    + "botJobInsertStatement (bot-loadable code: through servers/shared/bot-job-seam.js). Offenders: " + offenders.join(" | "));
});

test("no UPDATE of a MAC-covered bot_jobs column outside the seal module and the converter", () => {
  const offenders = [];
  for (const file of files()) {
    const rel = relative(ROOT, file).split("\\").join("/");
    if (Object.prototype.hasOwnProperty.call(COVERED_UPDATE_ALLOWED, rel)) continue;
    const src = code(readFileSync(file, "utf8"));
    UPDATER.lastIndex = 0;
    let m;
    while ((m = UPDATER.exec(src)) !== null) {
      const cols = [...m[1].matchAll(/([A-Za-z_]+)\s*=/g)].map((x) => x[1].toLowerCase());
      const hit = cols.filter((c) => COVERED.includes(c));
      if (!hit.length) continue;
      const line = src.slice(0, m.index).split("\n").length;
      offenders.push(`${rel}:${line}: sets ${hit.join(", ")}`);
    }
  }
  assert.deepEqual(offenders, [], "these columns are inside the job MAC; changing one leaves a row that never runs. Offenders: " + offenders.join(" | "));
});

test("the allow-lists cannot rot, the seam imports nothing, and nothing bot-loadable mints a job MAC", () => {
  for (const rel of Object.keys(INSERT_ALLOWED)) {
    assert.ok(INSERTER.test(code(readFileSync(join(ROOT, rel), "utf8"))), `${rel} still inserts`);
  }
  const conv = readFileSync(join(ROOT, "servers/gateway/boot/bot-job-mac.js"), "utf8");
  assert.ok(/job_mac/.test(conv), "the converter writes the MAC with what it seals");
  const seam = readFileSync(join(ROOT, "servers/shared/bot-job-seam.js"), "utf8");
  assert.equal(/^\s*import\s/m.test(seam), false, "servers/shared/bot-job-seam.js imports nothing");
  for (const file of [...walk(join(ROOT, "scripts", "pi-bots")), ...walk(join(ROOT, "bundles"))]) {
    const src = code(readFileSync(file, "utf8"));
    // An import (static, re-export or literal dynamic) of the host-only seal; a prose mention is fine.
    if (/(?:\bfrom\s*|\bimport\s*\(?\s*)["'`][^"'`]*bot-job-seal\.js["'`]/.test(src) && !file.endsWith("bridge.mjs")) {
      assert.fail(`${relative(ROOT, file)} imports the host-only job seal: bot-loadable code uses servers/shared/bot-job-seam.js`);
    }
    if (/\bmacBotJob\(|\bplanBotJobGeneration\(/.test(src)) assert.fail(`${relative(ROOT, file)} mints a job MAC outside the seal module`);
  }
});
