/**
 * report-schedule — a report's schedule in BOTH directions: the picker's structured form turned into the
 * cron expression the owner route already stores, and a stored cron turned back into the form the picker
 * can show.
 *
 *   scheduleToCron({every, days?, dayOfMonth?, time, tz}) → {ok:true, cron, tz} | {ok:false, code}
 *   cronToSchedule(cron, tz) → {every, days?, dayOfMonth?, time, tz} | null
 *
 * `null` from cronToSchedule means "Custom schedule": a cron this picker cannot express. The page shows
 * it as "Custom schedule: <cron>" and edits it in Advanced; the bot tool lane calls the same module, so a
 * bot never has to write cron either.
 *
 * The four forms the picker offers:
 *
 *   {every: "day", time}                     → `m h * * *`
 *   {every: "weekdays", time}                → `m h * * 1-5`
 *   {every: "week", days: ["mon", …], time}  → `m h * * <cron day numbers, ascending>`
 *   {every: "month", dayOfMonth, time}       → `m h <dom> * *`
 *
 * PURE: no I/O, no clock, no database. `validTimeZone` is the same zone check the schedule routes make,
 * and the words a person reads come from schedule-words.js (`describeCron`), never from here.
 *
 * THE DAY OF THE MONTH IS 1–28, never up to 31: every month has a 28th, so a schedule picked here never
 * silently skips February (parseWhen's own `day_of_month` hint says the same thing). A cron asking for a
 * later day is not expressible, so cronToSchedule answers null for it and the page calls it custom.
 *
 * cronToSchedule accepts only the CANONICAL shapes scheduleToCron emits (no leading zeros, no repeats,
 * ascending day lists, `1-5` as the weekday range, months always `*`), which is what makes the round trip
 * exact: every form the picker makes reads back as itself.
 */
import { validTimeZone } from "./relative-dates.js";

/** The four forms the picker offers, in the order it lists them. */
export const SCHEDULE_EVERY = Object.freeze(["day", "weekdays", "week", "month"]);

/** The days a "week" schedule may name, in the order the picker lists them. */
export const SCHEDULE_DAYS = Object.freeze(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

/** The last day of the month this picker offers: every month has a 28th. */
export const DAY_OF_MONTH_MAX = 28;

/** Cron's own day numbers: 0 = Sunday, as every cron expression in this tree reads them. */
const DAY_NUM = Object.freeze({ sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 });

/** Cron numbers back to their day words, by index (0 = Sunday). */
const CRON_DAYS = Object.freeze(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);

/** "HH:MM", 24-hour, the value an `<input type="time">` holds. */
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** A canonical cron minute: 0 to 59 with no leading zero (the shape scheduleToCron writes). */
const MIN_RE = /^(0|[1-9]\d?)$/;

/** A canonical cron hour: 0 to 23 with no leading zero. */
const HOUR_RE = /^(0|[1-9]|1\d|2[0-3])$/;

/** A canonical cron day of the month: 1 to 28. */
const DOM_RE = /^(?:[1-9]|1\d|2[0-8])$/;

const pad = (n) => String(n).padStart(2, "0");
const str = (v) => (typeof v === "string" ? v.trim() : "");

/**
 * The picker's form as the cron expression to store.
 *
 * @param {{every?: string, days?: string[], dayOfMonth?: number|string, time?: string, tz?: string}} input
 * @returns {{ok: true, cron: string, tz: string} | {ok: false, code: string}}
 *   the refusal codes are `unknown_every`, `bad_time`, `bad_days`, `bad_day_of_month` and `bad_tz`
 */
export function scheduleToCron({ every, days, dayOfMonth, time, tz } = {}) {
  const zone = validTimeZone(tz);
  if (!zone) return { ok: false, code: "bad_tz" };
  const form = str(every);
  if (!SCHEDULE_EVERY.includes(form)) return { ok: false, code: "unknown_every" };
  const at = TIME_RE.exec(str(time));
  if (!at) return { ok: false, code: "bad_time" };
  const hour = Number(at[1]);
  const minute = Number(at[2]);

  let dom = "*";
  let dow = "*";
  if (form === "weekdays") dow = "1-5";
  if (form === "week") {
    const list = Array.isArray(days) ? days : [];
    const nums = [];
    for (const day of list) {
      const key = str(day).toLowerCase();
      if (!Object.hasOwn(DAY_NUM, key)) return { ok: false, code: "bad_days" };
      if (!nums.includes(DAY_NUM[key])) nums.push(DAY_NUM[key]);
    }
    // A week schedule with no day would mean "never": refused rather than stored as something else.
    if (!nums.length) return { ok: false, code: "bad_days" };
    nums.sort((a, b) => a - b);
    dow = nums.join(",");
  }
  if (form === "month") {
    const n = Number(dayOfMonth);
    if (!Number.isInteger(n) || n < 1 || n > DAY_OF_MONTH_MAX) return { ok: false, code: "bad_day_of_month" };
    dom = String(n);
  }
  return { ok: true, cron: `${minute} ${hour} ${dom} * ${dow}`, tz: zone };
}

/**
 * A stored cron as the picker's form, or null when the picker cannot express it ("Custom schedule").
 *
 * @param {string} cron a 5-field cron expression
 * @param {string|null} tz the zone the cron is read in; an unusable one reads back as null
 * @returns {null|{every: string, days?: string[], dayOfMonth?: number, time: string, tz: string|null}}
 */
export function cronToSchedule(cron, tz) {
  const fields = typeof cron === "string" ? cron.trim().split(/\s+/) : [];
  if (fields.length !== 5) return null;
  const [mi, h, dom, mon, dow] = fields;
  // A schedule that changes month by month, or at a step within the hour, is not one of the four forms.
  if (mon !== "*") return null;
  if (!MIN_RE.test(mi) || Number(mi) > 59) return null;
  if (!HOUR_RE.test(h)) return null;
  const time = `${pad(Number(h))}:${pad(Number(mi))}`;
  const zone = validTimeZone(tz) || null;

  if (dom === "*") {
    if (dow === "*") return { every: "day", time, tz: zone };
    if (dow === "1-5") return { every: "weekdays", time, tz: zone };
    const parts = dow.split(",");
    if (!parts.every((part) => /^[0-6]$/.test(part))) return null;
    const nums = parts.map(Number);
    // Emitted lists are sorted and hold no repeat; anything else is somebody's own cron.
    if (nums.some((n, i) => i > 0 && n <= nums[i - 1])) return null;
    return { every: "week", days: nums.map((n) => CRON_DAYS[n]), time, tz: zone };
  }
  if (dow === "*" && DOM_RE.test(dom)) return { every: "month", dayOfMonth: Number(dom), time, tz: zone };
  return null;
}

export default { scheduleToCron, cronToSchedule };