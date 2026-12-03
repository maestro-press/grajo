/**
 * S26 round 5 (F11): the inventory of every code path that writes what a bot-cron schedule's seal
 * covers (a new `schedules` row, or its task / cron_expression / description).
 *
 * A bot routine (`pipeline:botcron:<bot>`) is sealed by `servers/shared/bot-schedule-seal.js` at the
 * owner-side writers only; every other writer below is REVIEWED as unable to make or change a bot
 * routine. A new writer, or a second one in a reviewed file, fails here until it is reviewed: does it
 * write a bot routine, and if so, does it seal it (owner only) or refuse?
 *
 * Writes that touch none of those columns (next_run, last_run, enabled) are outside the seal: a bot
 * can already rewrite them in crow.db, and they never change WHAT a routine runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = join(import.meta.dirname, "..");
const ROOTS = ["servers", "scripts", "bundles"];
const WRITE_RE = /INSERT INTO schedules|UPDATE schedules SET (?:\$\{|(?:(?!WHERE)[^"`'])*\b(?:task|cron_expression|description)\s*=)/g;

/** file → { count, why } */
const REVIEWED = {
  // Operator only (notOperatorCall); a bot routine is sealed through the seam, or refused where no
  // seal is installed. Two INSERT strings (with / without the tz column) are one write.
  "servers/memory/server.js": { count: 3, why: "create seals a bot routine (creator owner); update re-seals only a routine that verifies" },
  // The owner's own dashboard chat only (ownerChatTurn); sealed with creator owner, removed if it cannot be.
  "servers/gateway/ai/tool-executor.js": { count: 1, why: "crow_schedule_bot" },
  // The Schedule page: reminders only (scheduleKind must be reminder; edits pin WHERE task = the old task).
  "servers/gateway/schedule-actions.js": { count: 4, why: "createReminder / editReminder, reminder rows only" },
  // A report's own row (report:rpt-…), never a bot routine.
  "servers/gateway/reports/schedule-set.js": { count: 3, why: "report rows only" },
  // Crow's voice reminders ('reminder:' || ?).
  "servers/gateway/voice/own-tools.js": { count: 1, why: "reminder rows only" },
  // News' daily briefing row (media:briefing).
  "bundles/media/server/schedule.js": { count: 2, why: "the briefing row only" },
};

function* files(dir) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "test" || name === "tests" || name.startsWith(".")) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* files(p);
    else if (/\.(m?js)$/.test(name)) yield p;
  }
}

test("every writer of a schedule's sealed columns is reviewed", () => {
  const found = {};
  for (const root of ROOTS) {
    for (const p of files(join(REPO, root))) {
      const n = (readFileSync(p, "utf8").match(WRITE_RE) || []).length;
      if (n) found[relative(REPO, p)] = n;
    }
  }
  const unreviewed = Object.keys(found).filter((f) => !REVIEWED[f]);
  assert.deepEqual(unreviewed, [], `new schedule writer(s): review whether they can write a bot routine, then list them: ${unreviewed.join(", ")}`);
  for (const [f, { count }] of Object.entries(REVIEWED)) {
    assert.equal(found[f] || 0, count, `${f}: the number of schedule writes changed; review the new one`);
  }
});
