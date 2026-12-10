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
 * A file that stages its records through the box MCP server cannot satisfy that rule in either
 * direction — that server has no clock seam and stamps the REAL clock — so such a file takes its NOW
 * from `Date.now()` instead, and the last test here holds it to that. `EXCEPTIONS` stays for a reason
 * that can be neither fixed by moving the constant nor by using the real clock; nothing needs one now.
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
 * Reviewed exemptions, empty on purpose: the only two files that ever needed one (they stage through
 * the box MCP tools, whose server is built without a clock seam, so a far-future NOW made the route
 * read their records as past the 7-day TTL) now take their NOW from `Date.now()` — which is the one
 * clock that agrees with that server in both directions, so the rule below is satisfiable rather than
 * exemptible. An entry here is still reviewed, with why, and the stale-entry test below still applies.
 */
const EXCEPTIONS = Object.freeze({});

/** A top-level `NOW` pinned to a literal date: `const NOW = Date.parse("…")`. */
const NOW_LINE = /^(?:const|let|var)\s+NOW\s*=\s*Date\.parse\(\s*"([^"]+)"\s*\)/;

/** A top-level `NOW` and whatever it is assigned: `const NOW = <rhs>`. */
const NOW_ASSIGNMENT = /^(?:const|let|var)\s+NOW\s*=\s*(.+?)\s*;?\s*$/;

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

/**
 * THE OTHER CLOCK DIRECTION, and the one that actually ran out.
 *
 * A file that builds the box MCP server (`createBoxFilesServer`, `servers/gateway/box-files/mcp.js`) is
 * stamped by `stagePendingWrite`'s own clock, `iso(now)` → `Date.now()`
 * (`servers/gateway/box-files/pending-store.js`), and the tool's staging path also SWEEPS with the real
 * clock (`listPendingRecords` → `sweepPendingRecords`, `now` unset): a pinned `NOW` therefore cannot be
 * fixed by moving it — far-future makes the route read every staged request as past its 7-day TTL, and
 * a literal in the past lets that sweep expire the requests the file stages with the same clock. The
 * only clock that agrees with the server in both directions is the real one.
 *
 * `box-files-tasks.test.js` went red on a date this way (its shared-cap test lost the records it had
 * staged with its own NOW); this rule keeps a pinned literal from coming back.
 */
test("a box-files test that builds the box MCP server takes NOW from the real clock", () => {
  const checked = [];
  const offenders = [];
  for (const file of boxFilesTestFiles()) {
    const text = readFileSync(join(TESTS_DIR, file), "utf8");
    // Only a file that publishes those tools: its records come from the server, not from a `now` seam.
    if (!text.includes("createBoxFilesServer(")) continue;
    text.split("\n").forEach((line, index) => {
      const match = NOW_ASSIGNMENT.exec(line);
      if (!match) return;
      checked.push(`${file}:${index + 1}`);
      if (/^Date\.now\(\)$/.test(match[1])) return;
      offenders.push(
        `${file}:${index + 1}: NOW is ${match[1]} — the box MCP server stamps the REAL clock, so a pinned `
        + "NOW drifts out of step with the requests this file stages; use `const NOW = Date.now()`",
      );
    });
  }
  // The rule is only worth anything if it sees the files it is guarding.
  assert.ok(checked.length >= 2, `expected the box-MCP-staging files with a NOW, found ${JSON.stringify(checked)}`);
  assert.deepEqual(offenders, []);
});