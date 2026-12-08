/**
 * Report setup P1, part 1: the schedule module (`servers/shared/report-schedule.js`).
 *
 * The schedule module is the ONE place a report's schedule is written in both directions: the picker's
 * structured form → the cron the owner route stores, and a stored cron → the form the picker shows. These
 * tests pin three things the page and the bot tool lane lean on:
 *
 *   - every form the picker can make reads back as itself (an exact round trip, so a save never quietly
 *     changes a schedule);
 *   - a cron the picker cannot express answers null ("Custom schedule"), and every cron it does accept is
 *     one `describeCron` can word (the page shows the words; the two must never disagree);
 *   - each refusal is a code, never a guessed schedule.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DAY_OF_MONTH_MAX, SCHEDULE_DAYS, SCHEDULE_EVERY, cronToSchedule, scheduleToCron,
} from "../servers/shared/report-schedule.js";
import { describeCron } from "../servers/shared/schedule-words.js";

const TZ = "America/Chicago";

/** Days compared as a set: cron lists them in cron order (Sunday first), the picker lists Monday first. */
const norm = (form) => ({ ...form, days: form.days ? [...form.days].sort() : undefined });

test("every form the picker can make round-trips exactly", () => {
  const forms = [
    { every: "day", time: "09:00" },
    { every: "day", time: "00:00" },
    { every: "day", time: "23:59" },
    { every: "weekdays", time: "08:30" },
    { every: "week", days: ["mon"], time: "07:05" },
    { every: "week", days: ["mon", "wed", "fri"], time: "18:00" },
    { every: "week", days: ["sat", "sun"], time: "10:00" },
    { every: "week", days: ["sun"], time: "10:00" },
    { every: "week", days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], time: "06:00" },
    { every: "month", dayOfMonth: 1, time: "09:00" },
    { every: "month", dayOfMonth: 15, time: "13:45" },
    { every: "month", dayOfMonth: DAY_OF_MONTH_MAX, time: "12:00" },
  ];
  for (const form of forms) {
    const made = scheduleToCron({ ...form, tz: TZ });
    assert.equal(made.ok, true, `${JSON.stringify(form)} is a form the picker makes`);
    assert.equal(made.tz, TZ);
    const back = cronToSchedule(made.cron, TZ);
    assert.ok(back, `${made.cron} reads back as a picker form`);
    assert.deepEqual(norm(back), norm({ ...form, tz: TZ }), `${made.cron} reads back as itself`);
    // And the other direction is exact too: the picker's own cron is what gets stored.
    const again = scheduleToCron(back);
    assert.equal(again.ok, true);
    assert.equal(again.cron, made.cron, "a form built from the cron stores the same cron");
  }
});

test("the cron shapes the four forms make", () => {
  const cron = (input) => scheduleToCron({ ...input, tz: TZ }).cron;
  assert.equal(cron({ every: "day", time: "09:00" }), "0 9 * * *");
  assert.equal(cron({ every: "day", time: "00:05" }), "5 0 * * *");
  assert.equal(cron({ every: "weekdays", time: "18:30" }), "30 18 * * 1-5");
  assert.equal(cron({ every: "week", days: ["mon"], time: "09:00" }), "0 9 * * 1");
  // Cron's own numbering, ascending: Sunday is 0, so it sorts first.
  assert.equal(cron({ every: "week", days: ["mon", "wed", "fri"], time: "09:00" }), "0 9 * * 1,3,5");
  assert.equal(cron({ every: "week", days: ["sat", "sun"], time: "09:00" }), "0 9 * * 0,6");
  assert.equal(cron({ every: "month", dayOfMonth: 1, time: "09:00" }), "0 9 1 * *");
});

test("weekdays are their own form, and a five-day week is not folded into it", () => {
  assert.deepEqual(cronToSchedule("0 9 * * 1-5", TZ), { every: "weekdays", time: "09:00", tz: TZ });
  // An enumerated Monday-to-Friday is a week list the picker can show, and it reads back as itself.
  assert.deepEqual(cronToSchedule("0 9 * * 1,2,3,4,5", TZ).days, ["mon", "tue", "wed", "thu", "fri"]);
  assert.equal(scheduleToCron(cronToSchedule("0 9 * * 1,2,3,4,5", TZ)).cron, "0 9 * * 1,2,3,4,5");
});

test("a cron the picker cannot express is null (Custom schedule)", () => {
  const custom = [
    "*/15 * * * *", // a step inside the hour
    "0 */2 * * *", // a step of hours
    "0,30 9 * * *", // two times a day
    "0 9 * * 2,1", // a day list that is not in cron order
    "0 9 * * 1,1", // a repeated day
    "0 9 30 * *", // a day of the month past 28
    "0 9 0 * *",
    "0 9 1 1 *", // a month-by-month schedule
    "0 09 * * 1", // a leading zero, which this module never writes
    "0 9 * * 7", // 7 is not a cron day here
    "0 9 * * * *", // six fields
    "0 9 * *",
    "not a cron",
    "",
    null,
    undefined,
  ];
  for (const cron of custom) {
    assert.equal(cronToSchedule(cron, TZ), null, `${JSON.stringify(cron)} is a custom schedule`);
  }
});

test("every cron the picker accepts is one describeCron can word", () => {
  const accepted = ["0 9 * * *", "30 18 * * 1-5", "0 9 * * 1", "0 9 * * 0,6", "0 9 * * 3,5", "0 9 1 * *", "0 9 28 * *", "5 0 * * *"];
  for (const cron of accepted) {
    assert.ok(cronToSchedule(cron, TZ), `${cron} is a picker form`);
    for (const lang of ["en", "es"]) {
      const words = describeCron(cron, lang);
      assert.ok(typeof words === "string" && words.length > 0, `${cron} is worded in ${lang}`);
    }
  }
  // ... and the one the page calls custom is not worded by describeCron either, for a step expression.
  assert.equal(describeCron("*/15 * * * *", "en"), "Every 15 minutes");
  // A step the picker refuses still has words (the page shows its own "Custom schedule" line for it, and
  // the words are the fallback for a cron describeCron does know), so the page never prints nothing.
});

test("each refusal is a code", () => {
  const bad = (input, code) => {
    const out = scheduleToCron({ tz: TZ, ...input });
    assert.equal(out.ok, false, `${JSON.stringify(input)} is refused`);
    assert.equal(out.code, code, `${JSON.stringify(input)} → ${code}`);
  };
  bad({ every: "hour", time: "09:00" }, "unknown_every");
  bad({ every: "", time: "09:00" }, "unknown_every");
  bad({ time: "09:00" }, "unknown_every");
  bad({ every: "day", time: "24:00" }, "bad_time");
  bad({ every: "day", time: "9:60" }, "bad_time");
  bad({ every: "day", time: "0900" }, "bad_time");
  bad({ every: "day", time: "9:5" }, "bad_time");
  bad({ every: "day", time: "" }, "bad_time");
  bad({ every: "day", time: 900 }, "bad_time");
  bad({ every: "week", time: "09:00" }, "bad_days");
  bad({ every: "week", days: [], time: "09:00" }, "bad_days");
  bad({ every: "week", days: ["monday"], time: "09:00" }, "bad_days");
  bad({ every: "week", days: [1], time: "09:00" }, "bad_days");
  bad({ every: "month", time: "09:00" }, "bad_day_of_month");
  bad({ every: "month", dayOfMonth: 0, time: "09:00" }, "bad_day_of_month");
  bad({ every: "month", dayOfMonth: 29, time: "09:00" }, "bad_day_of_month");
  bad({ every: "month", dayOfMonth: 31, time: "09:00" }, "bad_day_of_month");
  bad({ every: "month", dayOfMonth: 1.5, time: "09:00" }, "bad_day_of_month");
  bad({ every: "day", time: "09:00", tz: "Mars/Olympus" }, "bad_tz");
  bad({ every: "day", time: "09:00", tz: "" }, "bad_tz");
  bad({ every: "day", time: "09:00", tz: null }, "bad_tz");
  bad({ every: "day", time: "09:00", tz: undefined }, "bad_tz");
});

test("the day of the month stops at 28 on purpose", () => {
  // Every month has a 28th, so a schedule picked here never skips a month; 29 and later do not.
  assert.equal(DAY_OF_MONTH_MAX, 28);
  assert.equal(scheduleToCron({ every: "month", dayOfMonth: 28, time: "09:00", tz: TZ }).ok, true);
  assert.equal(scheduleToCron({ every: "month", dayOfMonth: 29, time: "09:00", tz: TZ }).code, "bad_day_of_month");
  assert.equal(cronToSchedule("0 9 29 * *", TZ), null, "a stored 29 reads as custom, and stays editable as text");
});

test("the day words and forms the picker lists", () => {
  assert.deepEqual([...SCHEDULE_EVERY], ["day", "weekdays", "week", "month"]);
  assert.deepEqual([...SCHEDULE_DAYS], ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
  // Each day word is one the module accepts, and each cron day number maps back to it.
  const single = (day) => scheduleToCron({ every: "week", days: [day], time: "09:00", tz: TZ }).cron;
  assert.equal(single("mon"), "0 9 * * 1");
  assert.equal(single("sun"), "0 9 * * 0");
  assert.equal(single("sat"), "0 9 * * 6");
});

test("an unusable zone reads back as no zone, and a usable one as itself", () => {
  assert.equal(cronToSchedule("0 9 * * 1", "Mars/Olympus").tz, null);
  assert.equal(cronToSchedule("0 9 * * 1", null).tz, null);
  assert.equal(cronToSchedule("0 9 * * 1", "Europe/Madrid").tz, "Europe/Madrid");
  assert.equal(cronToSchedule("0 9 * * 1", "UTC").tz, "UTC");
});

test("the comma day list is the one cronToSchedule accepts sorted, with no repeats", () => {
  assert.deepEqual(cronToSchedule("0 9 * * 0,6", TZ).days, ["sun", "sat"]);
  assert.deepEqual(cronToSchedule("0 9 * * 6", TZ).days, ["sat"]);
  assert.equal(cronToSchedule("0 9 * * 0,6,6", TZ), null);
});