/**
 * THE BOX FILES TESTS MUST NOT CARRY A CLOCK THAT RUNS OUT.
 *
 * The phase-3 approve tests pin a `const NOW = Date.parse("…")` and give their fake Box token an
 * `expiresAt` of `NOW + 1h`. A fixed NOW stops being harmless the moment the real clock passes it: a
 * pinned clock that has already gone by turns any check the code makes against the REAL clock into a
 * refusal (that is how the approve path's renewal time bomb went off — see
 * `box-files-approve-clock.test.js`), and the test then fails on a date instead of on a change.
 *
 * So every `box-files-*.test.js`'s top-level NOW must be a date the suite will not reach: this guard
 * fails when a file's NOW is less than `MIN_AHEAD_MS` ahead of the real clock, and says what to do —
 * inject the clock, or use a far-future NOW.
 *
 * A file may be EXEMPT with a reason (`EXCEPTIONS`), and only for a reason that cannot be fixed by
 * moving the constant: some of these stage their requests through an MCP tool whose server is built
 * with no clock seam, so their records carry the REAL time and a far-future NOW makes them read as past
 * their 7-day TTL. Every exemption is listed here, reviewed, with why.
 *
 * A test may still inject a deliberately PAST clock — that is the whole point of the approve-clock
 * test — as long as it is not the file's top-level `NOW`: a `NOW` is a test's "the time until which
 * this suite is valid", and that one must be far away.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));

/** The horizon a file's fixed NOW must stay ahead of the real clock. */
export const MIN_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Reviewed exemptions. Each one stages its records through the MCP tool, whose server is built without
 * a clock seam (`createBoxFilesServer({ client, crowHome })`), so `stagePendingWrite` stamps the REAL
 * time: with a far-future NOW the route's TTL check (`now - created_at > 7 days`) reads every request as
 * `expired` and the whole file fails. Moving the constant cannot fix that; adding a clock seam to that
 * server can, and is a separate change.
 */
const EXCEPTIONS = Object.freeze({
  "box-files-tasks.test.js":
    "stages through the box MCP tools (no clock seam on that server), so the record carries the real time; "
    + "a far-future NOW makes the route read it as past its 7-day TTL (expired).",
  "box-files-comments.test.js":
    "stages through the box MCP tools (no clock seam on that server), so the record carries the real time; "
    + "a far-future NOW makes the route read it as past its 7-day TTL (expired).",
});

/** A top-level `NOW` pinned to a literal date: `const NOW = Date.parse("…")`. */
const NOW_LINE = /^(?:const|let|var)\s+NOW\s*=\s*Date\.parse\(\s*"([^"]+)"\s*\)/;

function boxFilesTestFiles() {
  return readdirSync(TESTS_DIR).filter((name) => /^box-files-.*\.test\.js$/.test(name)).sort();
}

/** Every top-level NOW in one file: `[{line, date, at}]`. */
function pinnedClocks(file) {
  const found = [];
  const text = readFileSync(join(TESTS_DIR, file), "utf8");
  text.split("\n").forEach((line, index) => {
    const match = NOW_LINE.exec(line);
    if (!match) return;
    found.push({ line: index + 1, date: match[1], at: Date.parse(match[1]) });
  });
  return found;
}

test("no box-files test pins a NOW that the real clock is about to pass", () => {
  const files = boxFilesTestFiles();
  assert.ok(files.length > 0, "the box-files tests are where this guard expects them");

  const pinned = [];
  const problems = [];
  for (const file of files) {
    const clocks = pinnedClocks(file);
    if (clocks.length === 0) continue;
    // An exemption is only for a file that really carries a NOW: a stale entry must not hide one.
    pinned.push(file);
    const exempt = EXCEPTIONS[file];
    if (exempt) continue;
    for (const clock of clocks) {
      if (!Number.isFinite(clock.at)) {
        problems.push(`${file}:${clock.line}: NOW is not a date this guard can read (${JSON.stringify(clock.date)})`);
        continue;
      }
      if (clock.at - Date.now() < MIN_AHEAD_MS) {
        problems.push(
          `${file}:${clock.line}: NOW (${clock.date}) is less than 30 days ahead of the real clock — `
          + "inject the clock, or use a far-future NOW (e.g. 2099-06-01T12:00:00.000Z)",
        );
      }
    }
  }

  // The guard is only worth anything if it actually sees the constants it is guarding.
  assert.ok(pinned.length >= 4, `expected several box-files tests with a pinned NOW, found ${JSON.stringify(pinned)}`);
  assert.deepEqual(problems, []);
});

test("every exemption names a box-files test that exists and pins a NOW", () => {
  const files = new Set(boxFilesTestFiles());
  for (const [file, reason] of Object.entries(EXCEPTIONS)) {
    assert.equal(files.has(file), true, `the exemption for ${file} names no test file`);
    assert.equal(pinnedClocks(file).length > 0, true, `the exemption for ${file} is stale: that file pins no NOW`);
    assert.ok(typeof reason === "string" && reason.length > 20, `the exemption for ${file} carries no reason`);
  }
});