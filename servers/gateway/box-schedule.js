/**
 * The booking calendar — the persistent half of the one box calendar (the
 * private engineering notes §6.3). The active hold lives in
 * ./box-reservation.js; this module is the schedule that hold is taken from:
 * model windows, manual holds, the nightly audit and GPU jobs all book their
 * time here, and the active hold is at most one of those bookings at a time.
 *
 * On disk it is `{version: 1, bookings: [...]}` at `schedulePath()`. Every
 * write goes to a temp file and is renamed in the same directory, and every
 * read-modify-write runs under the one box lock from ./box-reservation.js
 * (never the lock the hold file would imply: the lock lives beside the
 * calendar so two processes with different hold paths still serialise).
 *
 * A missing file is an empty calendar. A file that is not JSON, or one with
 * no `bookings` array, raises CalendarCorruptError from every function that
 * reads it, and is never reset or overwritten: a calendar we cannot read is a
 * calendar whose promises we cannot see, so replacing it would drop someone's
 * booked time. Hold reads (`readReservation`) never touch this file.
 *
 * Bookings persist `start` / `end` as ISO-8601 UTC strings; callers pass epoch
 * milliseconds (or "now" / "asap" for `book`), and all comparisons are in ms.
 * `[start, end)` overlap is a conflict, so adjacent windows [a, b) [b, c) sit
 * side by side. An unexpired active hold with no `booking_id` is a legacy
 * writer's hold and occupies `[started_at, expires_at)` in the same checks; a
 * hold that names a booking (or one of a series' occurrences) is represented
 * by that booking, not counted twice. A booking whose approval is declined —
 * stored, or pending past its 12 h TTL — occupies no time at all; one whose
 * approval is still pending occupies its slot exactly like an approved one, so
 * a second booking can never take the same time while the owner is deciding,
 * and `approveBooking` re-checks the slot under the lock before it clears.
 *
 * A daily booking (`recur: {daily: "HH:MM-HH:MM"}`, optional `until`) is ONE
 * series row: `start` is the first occurrence's start, `end` is null while the
 * series is open-ended, and each occurrence is read through the row's
 * `occurrences` map keyed by the LOCAL date its start falls on (no entry means
 * "booked"). Occurrence ids are `<series id>@YYYY-MM-DD`; the series row is
 * never pruned, so its occurrences stay addressable, while a cancelled series
 * ages out like any other finished booking. Occurrence-map entries older than
 * 30 days are dropped on write.
 *
 * Occurrences expand in local wall-clock time: `new Date(y, m, d, hh, mm)` in
 * the process's zone, so a window keeps its clock across a DST change. A wall
 * time that does not exist (spring forward) becomes the top of the next hour,
 * and whether a window crosses midnight is decided from the clock times in its
 * spec (end at or before start), never from the resolved instants: a window
 * that does not cross midnight but collapses to zero length in the
 * spring-forward gap occupies nothing that day. An occurrence belongs to the
 * day it starts on.
 *
 * Calendar v2 (additive). The file stays `{version: 1, bookings}`: a v2 booking
 * is a v1 booking plus optional fields (`box`, `boxes`, `prod_impact`,
 * `prod_note`, `ci_pause`, `deadman`, `gates`, `attended`, `keys`, `notes`,
 * `requested_by`) and a weekly `recur`. Readers and writers here carry every
 * booking row through untouched, so an older build reads and rewrites the same
 * file without losing a field. `box` names a booking's box (default `local`;
 * the registry is `<calendar dir>/boxes.json`, see `listBoxes`); conflicts and
 * gaps are per box. Another box's booking can never be activated here
 * (`box_not_local`): the hold file is this host's own.
 *
 * A pending approval older than 12 h (the private engineering notes §7.10)
 * reads as declined without writing the file, so a stale request can never be
 * approved by waiting. Done, cancelled and lapsed bookings are pruned once
 * they ended more than 30 days ago.
 *
 * A booking activated under one boot keeps the boot id it was activated under
 * (`active_boot_id`). The active hold lives on tmpfs and is gone after a
 * reboot, so an `active` booking (or occurrence) whose `active_boot_id` is
 * another boot's AND whose hold file no longer names it reads as `lapsed`: a
 * dead hold must never occupy time. A row with no `active_boot_id` (written
 * before this rule), an unreadable current boot id, or a hold file that still
 * names the booking is left exactly as it reads — fail toward "still active".
 * Locked write paths persist the lapse, since they rewrite the file anyway.
 *
 * The lock is not re-entrant: every public function is a lock-free
 * `…Locked` core plus a wrapper that takes the lock exactly once, and a
 * composed operation (book + activate) calls the cores directly.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import {
  _activateHoldLocked, _renewHoldLocked, besideNeedsFootprint, HoldConflictError, lockPath,
  readReservation, reservationPath, schedulePath, withReservationLock,
} from "./box-reservation.js";

// The path helper is part of the calendar's public surface.
export { schedulePath };

const CALENDAR_VERSION = 1;
const APPROVAL_TTL_MS = 12 * 60 * 60 * 1000;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const GAP_HORIZON_MS = 14 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// A daily expansion never walks more than this many local days, so a corrupt
// `until` far in the future cannot spin.
const MAX_SERIES_DAYS = 800;
const BOOKING_KINDS = Object.freeze(["window", "gpu-job", "manual", "audit", "automation"]);
const BOOKING_MODES = Object.freeze(["exclusive", "beside"]);
const LIVE_STATUSES = Object.freeze(["booked", "active"]);
const ALL_STATUSES = Object.freeze(["booked", "active", "done", "cancelled", "lapsed"]);
const DAILY_RE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;
const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKLY_RE = /^([A-Za-z]{3}(?:\s*,\s*[A-Za-z]{3})*)\s+(\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2})$/;
const WEEKDAYS = Object.freeze(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]);
// Date#getDay(): 0 is Sunday.
const WEEKDAY_OF_GETDAY = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);

// Calendar v2 (additive; the file stays `version: 1`, see the file header).
const LOCAL_BOX = "local";
const BOX_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const KEY_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const PROD_IMPACTS = Object.freeze(["none", "degraded", "down"]);
const GATE_STATES = Object.freeze(["pending", "met", "failed"]);
const MAX_BOXES = 8;
const MAX_GATES = 32;
const MAX_KEYS = 64;
// C0 and C1 control characters plus DEL.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
// Free text that may span lines: tab and newline are allowed there only.
const CONTROL_NO_NEWLINE_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

export class CalendarCorruptError extends Error {
  constructor(message = "the box calendar file is unreadable") {
    super(message);
    this.name = "CalendarCorruptError";
    this.code = "calendar_corrupt";
    this.http = 500;
  }
}

export class BookingConflictError extends Error {
  /** @param {Object} conflict the booking (or legacy hold) in the way. */
  constructor(conflict) {
    const owner = (conflict && conflict.owner) || "unknown";
    const reason = conflict && conflict.kind === "legacy-hold"
      ? "a live hold"
      : (conflict && conflict.id ? `booking ${conflict.id}` : "a booking");
    const until = conflict && conflict.end ? ` until ${conflict.end}` : "";
    super(`box is booked by ${owner} (${reason})${until}`);
    this.name = "BookingConflictError";
    this.code = "booking_conflict";
    this.http = 409;
    this.conflict = conflict;
  }
}

function codeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  return Object.assign(err, extra);
}

function badBooking(message) {
  const err = new TypeError(message);
  err.code = "bad_booking";
  return err;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** Epoch ms for a number or a date string; null when it is neither. */
function msOf(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function positiveMinutes(minutes, where) {
  const mins = Number(minutes);
  if (!Number.isFinite(mins) || mins <= 0) {
    throw badBooking(`${where}: minutes must be a positive number`);
  }
  return mins;
}

function optionalNumber(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((entry) => typeof entry === "string" && entry !== "");
}

function newBookingId() {
  return "bk_" + randomBytes(6).toString("hex");
}

/** The lock file for a calendar path: always beside the calendar file. */
function lockFileFor(path) {
  return path ? join(dirname(path), "crow-box-schedule.lock") : lockPath();
}

function lockOptions(options) {
  if (options && options.lock) return options.lock;
  return { path: lockFileFor(options && options.path) };
}

// ---------------------------------------------------------------------------
// The boot a booking was activated under.

const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

/**
 * This machine's boot id, or null when it cannot be read (never a throw).
 *
 * `override` is the test seam: a string, or a function returning one (so one
 * call can be given a different boot than the next). Without an override the
 * file `CROW_BOOT_ID_PATH` names — for subprocess tests — or the kernel's own
 * `/proc/sys/kernel/random/boot_id` is read.
 */
function currentBootId(override) {
  try {
    // A given override decides on its own: a function that returns nothing is
    // the test's way of saying "this boot id is unreadable".
    if (typeof override === "function" || typeof override === "string") {
      const value = typeof override === "function" ? override() : override;
      if (typeof value !== "string") return null;
      const text = value.trim();
      return text === "" ? null : text;
    }
    const text = readFileSync(process.env.CROW_BOOT_ID_PATH || BOOT_ID_PATH, "utf8").trim();
    return text === "" ? null : text;
  } catch {
    return null;
  }
}

/**
 * State shared by every read in one call: the clock, the hold file, and the
 * current boot id (resolved at most once, and only when a booking needs it).
 */
function calendarContext({ now = Date.now(), holdPath, bootId } = {}) {
  let resolved;
  let read = false;
  return {
    now,
    holdPath,
    bootId() {
      if (!read) { resolved = currentBootId(bootId); read = true; }
      return resolved;
    },
  };
}

/**
 * True when a booking (or occurrence) says `active` but its hold did not
 * survive a reboot: it carries another boot's `active_boot_id`, and the hold
 * file is gone (expired included) or names a different booking. A missing
 * `active_boot_id` is a row written before this rule and never qualifies; an
 * unreadable hold file is not evidence the hold is gone.
 */
function staleActive(entry, id, ctx) {
  if (!ctx || !entry || entry.status !== "active") return false;
  const recorded = typeof entry.active_boot_id === "string" ? entry.active_boot_id.trim() : "";
  if (recorded === "") return false;
  const boot = ctx.bootId();
  if (boot == null || boot === recorded) return false;
  const hold = readReservation({ path: ctx.holdPath || reservationPath(), now: ctx.now });
  if (hold && hold.corrupt) return false;
  if (hold && hold.booking_id === id) return false;
  return true;
}

/**
 * Mark every active booking (or occurrence) whose hold died with a reboot
 * `lapsed`, in memory. Only a LOCKED WRITE path calls this — the lapse then
 * lands on disk through the write that path was about to make anyway. A pure
 * read never writes.
 */
function lapseStaleActives(cal, ctx) {
  let changed = false;
  for (const booking of cal.bookings) {
    if (!booking || typeof booking !== "object") continue;
    if (booking.recur) {
      const overrides = booking.occurrences && typeof booking.occurrences === "object"
        ? booking.occurrences
        : null;
      if (!overrides) continue;
      for (const key of Object.keys(overrides)) {
        const override = overrides[key];
        if (!override || typeof override !== "object") continue;
        const id = `${booking.id}@${key}`;
        if (!staleActive({ status: override.status, active_boot_id: override.active_boot_id }, id, ctx)) continue;
        overrides[key] = { ...override, status: "lapsed" };
        console.warn(`[box-schedule] booking ${id} lapsed: its hold did not survive a reboot`);
        changed = true;
      }
      continue;
    }
    if (!staleActive(booking, booking.id, ctx)) continue;
    booking.status = "lapsed";
    console.warn(`[box-schedule] booking ${booking.id} lapsed: its hold did not survive a reboot`);
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Local wall-clock recurrence.

const pad2 = (n) => String(n).padStart(2, "0");

/** `YYYY-MM-DD` for the local date `ms` falls on. */
function localDayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** `{year, month0, day}` for a `YYYY-MM-DD` key, or null. */
function parseDayKey(key) {
  const m = typeof key === "string" ? DATE_KEY_RE.exec(key) : null;
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const probe = new Date(y, mo, d);
  if (probe.getFullYear() !== y || probe.getMonth() !== mo || probe.getDate() !== d) return null;
  return { y, m: mo, d };
}

function dayKeyOf(y, m, d) {
  const probe = new Date(y, m, d);
  return `${probe.getFullYear()}-${pad2(probe.getMonth() + 1)}-${pad2(probe.getDate())}`;
}

/** `"HH:MM-HH:MM"` as `{startH, startM, endH, endM}`, or null when malformed. */
function parseDaily(spec) {
  if (typeof spec !== "string") return null;
  const m = DAILY_RE.exec(spec.trim());
  if (!m) return null;
  const startH = Number(m[1]);
  const startM = Number(m[2]);
  const endH = Number(m[3]);
  const endM = Number(m[4]);
  if (startH > 23 || endH > 23 || startM > 59 || endM > 59) return null;
  return { startH, startM, endH, endM };
}

/**
 * `"Mon,Wed 19:00-21:00"` as `{days, text, spec}`: `days` is a Set of
 * Date#getDay() numbers, `text` the canonical form (Monday-first, zero-padded
 * clock). Null when malformed or a weekday repeats.
 */
function parseWeekly(value) {
  if (typeof value !== "string") return null;
  const m = WEEKLY_RE.exec(value.trim());
  if (!m) return null;
  const names = m[1].split(",").map((n) => n.trim().toLowerCase());
  const days = new Set();
  for (const name of names) {
    const idx = WEEKDAYS.findIndex((w) => w.toLowerCase() === name);
    if (idx < 0) return null;
    const getDay = (idx + 1) % 7;
    if (days.has(getDay)) return null;
    days.add(getDay);
  }
  const spec = parseDaily(m[2]);
  if (!spec) return null;
  const ordered = WEEKDAYS.filter((_, idx) => days.has((idx + 1) % 7));
  const clock = `${pad2(spec.startH)}:${pad2(spec.startM)}-${pad2(spec.endH)}:${pad2(spec.endM)}`;
  return { days, spec, text: `${ordered.join(",")} ${clock}` };
}

/**
 * The recurrence a `recur` object names: `{spec, days}` (`days` null for a
 * daily series), or null when it is malformed. Exactly one of daily / weekly.
 */
function recurSpecOf(recur) {
  if (!recur || typeof recur !== "object") return null;
  const hasDaily = recur.daily !== undefined && recur.daily !== null;
  const hasWeekly = recur.weekly !== undefined && recur.weekly !== null;
  if (hasDaily === hasWeekly) return null;
  if (hasDaily) {
    const spec = parseDaily(recur.daily);
    return spec ? { spec, days: null } : null;
  }
  const weekly = parseWeekly(recur.weekly);
  return weekly ? { spec: weekly.spec, days: weekly.days } : null;
}

/** True when the series runs on local date (y, m, d). */
function runsOn(rs, y, m, d) {
  return rs.days == null || rs.days.has(new Date(y, m, d).getDay());
}

/**
 * The epoch ms of a local wall-clock time. A wall time that does not exist
 * (the spring-forward hour) resolves to the top of the next hour instead of
 * the shifted instant the Date constructor picks.
 */
function wallClock(y, m, d, hh, mm) {
  const at = new Date(y, m, d, hh, mm, 0, 0);
  if (at.getHours() !== hh || at.getMinutes() !== mm) {
    return new Date(y, m, d, hh + 1, 0, 0, 0).getTime();
  }
  return at.getTime();
}

/** One occurrence starting on local date (y, m, d): `{start, end}` in ms. */
function occurrenceBounds(y, m, d, spec) {
  const start = wallClock(y, m, d, spec.startH, spec.startM);
  // Whether the window crosses midnight is a property of the SPEC, not of the
  // resolved instants: on a spring-forward day a wall time that does not exist
  // resolves to the top of the next hour, so 02:10-02:50 becomes 03:00-03:00.
  // Reading that as "end <= start" would stretch it to the next day; whether
  // it crosses midnight is decided here, from the clock times it names.
  const crossesMidnight = (spec.endH * 60 + spec.endM) <= (spec.startH * 60 + spec.startM);
  const end = wallClock(y, m, d + (crossesMidnight ? 1 : 0), spec.endH, spec.endM);
  return { start, end };
}

/** Local date keys from `fromKey` through `toKey`, at most MAX_SERIES_DAYS. */
function* localDays(fromKey, toKey) {
  const parsed = parseDayKey(fromKey);
  if (!parsed) return;
  let y = parsed.y;
  let m = parsed.m;
  let d = parsed.d;
  for (let i = 0; i < MAX_SERIES_DAYS; i += 1) {
    const key = dayKeyOf(y, m, d);
    if (key > toKey) return;
    yield { y, m, d, key };
    const next = new Date(y, m, d + 1);
    y = next.getFullYear();
    m = next.getMonth();
    d = next.getDate();
  }
}

/**
 * Every occurrence of `series` overlapping [fromMs, toMs), in order. The walk
 * starts one local day before `fromMs`, so an occurrence that crosses midnight
 * into the range is found. Read-only; `occurrences` entries only carry
 * overrides (status, activated_at, an extended end).
 */
function expandSeries(series, fromMs = null, toMs = null, ctx = null) {
  if (!series || !series.recur) return [];
  const rs = recurSpecOf(series.recur);
  const firstMs = msOf(series.start);
  if (!rs || firstMs == null) return [];
  const spec = rs.spec;
  const lowerMs = Math.max(firstMs, (fromMs == null ? firstMs : fromMs) - DAY_MS);
  const untilKey = typeof series.until === "string" && DATE_KEY_RE.test(series.until) ? series.until : null;
  const upperKey = untilKey || localDayKey(toMs == null ? Date.now() : toMs);
  const overrides = series.occurrences && typeof series.occurrences === "object" ? series.occurrences : {};
  const out = [];
  const seen = new Set();
  for (const day of localDays(localDayKey(lowerMs), upperKey)) {
    if (!runsOn(rs, day.y, day.m, day.d)) continue;
    const bounds = occurrenceBounds(day.y, day.m, day.d, spec);
    if (toMs != null && bounds.start >= toMs) break;
    const key = localDayKey(bounds.start);
    if (seen.has(key)) continue;
    if (fromMs != null && bounds.end <= fromMs) continue;
    const override = overrides[key] && typeof overrides[key] === "object" ? overrides[key] : null;
    const storedEndMs = override ? msOf(override.end) : null;
    const endMs = storedEndMs != null && storedEndMs > bounds.end ? storedEndMs : bounds.end;
    // A window that does not cross midnight but resolves to no time at all
    // (both ends inside the spring-forward gap) occupies nothing that day.
    if (endMs <= bounds.start) continue;
    seen.add(key);
    let status = series.status === "cancelled"
      ? "cancelled"
      : (override && ALL_STATUSES.includes(override.status) ? override.status : "booked");
    if (ctx && override && status === "active"
        && staleActive({ status, active_boot_id: override.active_boot_id }, `${series.id}@${key}`, ctx)) {
      status = "lapsed";
    }
    out.push({
      key,
      start: bounds.start,
      end: endMs,
      status,
      activated_at: override && typeof override.activated_at === "string" ? override.activated_at : null,
    });
  }
  return out;
}

/** One occurrence as a booking-shaped entry (the shape `listBookings` returns). */
function occurrenceEntry(series, occ) {
  const entry = {
    ...series,
    id: `${series.id}@${occ.key}`,
    series_id: series.id,
    start: iso(occ.start),
    end: iso(occ.end),
    status: occ.status,
  };
  delete entry.occurrences;
  if (occ.activated_at) entry.activated_at = occ.activated_at;
  return entry;
}

// ---------------------------------------------------------------------------
// The box registry and the v2 booking fields.

const LOCAL_BOX_ENTRY = Object.freeze({ id: LOCAL_BOX, label: "This box", enforcement: "local" });
const warnedRegistries = new Set();

function warnRegistryOnce(file, reason) {
  const key = `${file}\n${reason}`;
  if (warnedRegistries.has(key)) return;
  warnedRegistries.add(key);
  console.warn(`[box-schedule] ignoring the box registry ${file}: ${reason}`);
}

/** `<calendar dir>/boxes.json`, beside the calendar file `path`. */
function registryPathFor(path) {
  return join(dirname(path || schedulePath()), "boxes.json");
}

/**
 * The boxes this calendar books. `local` (this instance's own box) is always
 * first; extra boxes come from `<calendar dir>/boxes.json`
 * (`{boxes: [{id, label?, enforcement: "mirror"}]}`). A missing file is just
 * `local`. An unreadable or invalid file is ignored as a whole, with one
 * warning per distinct problem: the calendar keeps working with `local` only.
 * @returns {{id: string, label: string, enforcement: string}[]}
 */
export function listBoxes({ path = schedulePath() } = {}) {
  const file = registryPathFor(path);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if (!err || err.code !== "ENOENT") warnRegistryOnce(file, `unreadable (${err && err.code ? err.code : "error"})`);
    return [{ ...LOCAL_BOX_ENTRY }];
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    warnRegistryOnce(file, "not valid JSON");
    return [{ ...LOCAL_BOX_ENTRY }];
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.boxes)) {
    warnRegistryOnce(file, "no boxes array");
    return [{ ...LOCAL_BOX_ENTRY }];
  }
  const out = [{ ...LOCAL_BOX_ENTRY }];
  const seen = new Set([LOCAL_BOX]);
  for (const entry of raw.boxes) {
    const id = entry && typeof entry === "object" ? entry.id : undefined;
    if (typeof id !== "string" || !BOX_ID_RE.test(id)) {
      warnRegistryOnce(file, "a box id is not [a-z0-9][a-z0-9-]{0,31}");
      return [{ ...LOCAL_BOX_ENTRY }];
    }
    if (seen.has(id)) {
      warnRegistryOnce(file, `box id "${id}" is repeated or reserved`);
      return [{ ...LOCAL_BOX_ENTRY }];
    }
    if (entry.enforcement !== "mirror") {
      warnRegistryOnce(file, `box "${id}" must have enforcement "mirror"`);
      return [{ ...LOCAL_BOX_ENTRY }];
    }
    const label = typeof entry.label === "string" && entry.label.trim() !== "" && entry.label.length <= 80
      && !CONTROL_RE.test(entry.label) ? entry.label.trim() : id;
    seen.add(id);
    out.push({ id, label, enforcement: "mirror" });
  }
  return out;
}

/** The boxes a stored booking occupies. A legacy row (no box) is `local`. */
function bookingBoxes(booking) {
  if (booking && Array.isArray(booking.boxes) && booking.boxes.length > 0) {
    const list = booking.boxes.filter((b) => typeof b === "string" && b !== "");
    if (list.length > 0) return list;
  }
  if (booking && typeof booking.box === "string" && booking.box !== "") return [booking.box];
  return [LOCAL_BOX];
}

function sharesBox(a, b) {
  for (const box of a) if (b.includes(box)) return true;
  return false;
}

/** A trimmed, control-free string within `max`, or null when absent/empty. */
function cleanText(value, max, where, { multiline = false } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw badBooking(`book: ${where} must be a string`);
  const text = value.trim();
  if (text === "") return null;
  if ((multiline ? CONTROL_NO_NEWLINE_RE : CONTROL_RE).test(text)) {
    throw badBooking(`book: ${where} contains a control character`);
  }
  if (text.length > max) throw badBooking(`book: ${where} is longer than ${max} characters`);
  return text;
}

function cleanBool(value, where) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") throw badBooking(`book: ${where} must be true or false`);
  return value;
}

/**
 * Validate the v2 booking fields. Returns only the fields that were given
 * (`box` is always set), already trimmed and normalised; throws `bad_booking`
 * (or `deadman_required`) otherwise.
 */
function validateExtras(input, registryIds) {
  const out = {};
  let boxList = null;
  if (input.boxes !== undefined && input.boxes !== null) {
    if (!Array.isArray(input.boxes) || input.boxes.length === 0 || input.boxes.length > MAX_BOXES) {
      throw badBooking(`book: boxes must be a list of 1 to ${MAX_BOXES} box ids`);
    }
    boxList = input.boxes.map((b) => (typeof b === "string" ? b.trim() : b));
  }
  const single = input.box === undefined || input.box === null || input.box === ""
    ? null
    : (typeof input.box === "string" ? input.box.trim() : input.box);
  if (single !== null && typeof single !== "string") throw badBooking("book: box must be a box id");
  if (boxList && single !== null && single !== boxList[0]) {
    throw badBooking("book: box must be the first of boxes when both are given");
  }
  const all = boxList || [single === null ? LOCAL_BOX : single];
  const seen = new Set();
  for (const id of all) {
    if (typeof id !== "string" || !BOX_ID_RE.test(id)) throw badBooking("book: a box id is not [a-z0-9][a-z0-9-]{0,31}");
    if (!registryIds.includes(id)) throw badBooking(`book: unknown box "${id}"`);
    if (seen.has(id)) throw badBooking(`book: box "${id}" is listed twice`);
    seen.add(id);
  }
  out.box = all[0];
  if (boxList) out.boxes = all;

  if (input.prod_impact !== undefined && input.prod_impact !== null && input.prod_impact !== "") {
    if (!PROD_IMPACTS.includes(input.prod_impact)) {
      throw badBooking(`book: prod_impact must be one of ${PROD_IMPACTS.join(" | ")}`);
    }
    out.prod_impact = input.prod_impact;
  }
  const prodNote = cleanText(input.prod_note, 200, "prod_note");
  if (prodNote != null) out.prod_note = prodNote;
  const ciPause = cleanBool(input.ci_pause, "ci_pause");
  if (ciPause != null) out.ci_pause = ciPause;
  const attended = cleanBool(input.attended, "attended");
  if (attended != null) out.attended = attended;

  if (input.deadman !== undefined && input.deadman !== null) {
    const d = input.deadman;
    if (typeof d !== "object" || Array.isArray(d)) throw badBooking("book: deadman must be {unit, fires_at, restores}");
    const unit = cleanText(d.unit, 120, "deadman.unit");
    const restores = cleanText(d.restores, 200, "deadman.restores");
    const firesText = cleanText(d.fires_at, 64, "deadman.fires_at");
    const firesMs = firesText == null ? null : msOf(firesText);
    if (unit == null || restores == null || firesMs == null) {
      throw badBooking("book: deadman needs a unit, a fires_at time and what it restores");
    }
    out.deadman = { unit, fires_at: iso(firesMs), restores };
  }
  if ((out.prod_impact === "degraded" || out.prod_impact === "down") && !out.deadman) {
    throw codeError(
      "deadman_required",
      `book: prod_impact "${out.prod_impact}" needs a deadman {unit, fires_at, restores} that restores prod`,
    );
  }

  if (input.gates !== undefined && input.gates !== null) {
    if (!Array.isArray(input.gates) || input.gates.length > MAX_GATES) {
      throw badBooking(`book: gates must be a list of at most ${MAX_GATES}`);
    }
    out.gates = input.gates.map((g, i) => {
      if (!g || typeof g !== "object" || Array.isArray(g)) throw badBooking(`book: gates[${i}] must be {text, state}`);
      const text = cleanText(g.text, 200, `gates[${i}].text`);
      if (text == null) throw badBooking(`book: gates[${i}].text is required`);
      const state = g.state === undefined || g.state === null || g.state === "" ? "pending" : g.state;
      if (!GATE_STATES.includes(state)) throw badBooking(`book: gates[${i}].state must be one of ${GATE_STATES.join(" | ")}`);
      return { text, state };
    });
  }

  if (input.keys !== undefined && input.keys !== null) {
    if (!Array.isArray(input.keys) || input.keys.length > MAX_KEYS) {
      throw badBooking(`book: keys must be a list of at most ${MAX_KEYS}`);
    }
    out.keys = input.keys.map((k, i) => {
      const key = typeof k === "string" ? k.trim() : k;
      if (typeof key !== "string" || !KEY_RE.test(key)) throw badBooking(`book: keys[${i}] must match ${KEY_RE}`);
      return key;
    });
  }

  const notes = cleanText(input.notes, 4000, "notes", { multiline: true });
  if (notes != null) out.notes = notes;
  const requestedBy = cleanText(input.requested_by, 80, "requested_by");
  if (requestedBy != null) out.requested_by = requestedBy;
  return out;
}

// ---------------------------------------------------------------------------
// The file itself.

/** Read and validate the calendar. `ENOENT` is an empty calendar. */
function readCalendar(path = schedulePath()) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { version: CALENDAR_VERSION, bookings: [] };
    throw new CalendarCorruptError(`the box calendar file is unreadable: ${err && err.message ? err.message : err}`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CalendarCorruptError("the box calendar file is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.bookings)) {
    throw new CalendarCorruptError("the box calendar file has no bookings array");
  }
  return { version: CALENDAR_VERSION, bookings: raw.bookings };
}

/**
 * Drop occurrence-map entries whose day ended more than 30 days ago. The
 * series row itself is kept (see `pruneBookings`).
 */
function pruneOccurrences(booking, now) {
  if (!booking.recur || !booking.occurrences || typeof booking.occurrences !== "object") return booking;
  const cutoff = now - PRUNE_AFTER_MS;
  for (const key of Object.keys(booking.occurrences)) {
    const parsed = parseDayKey(key);
    if (!parsed) {
      delete booking.occurrences[key];
      continue;
    }
    const dayMs = new Date(parsed.y, parsed.m, parsed.d).getTime();
    if (dayMs + DAY_MS < cutoff) delete booking.occurrences[key];
  }
  return booking;
}

/**
 * Old finished bookings are dropped. A series is kept for as long as it is
 * not cancelled; a cancelled one ages out on its last occurrence like any
 * other finished booking (an open-ended cancelled series has no last
 * occurrence, so it is kept).
 */
function pruneBookings(bookings, now) {
  return bookings.filter((booking) => {
    if (!booking || typeof booking !== "object") return false;
    if (booking.recur) {
      pruneOccurrences(booking, now);
      if (booking.status !== "cancelled") return true;
      const endMs = msOf(booking.end);
      return endMs == null || endMs >= now - PRUNE_AFTER_MS;
    }
    if (booking.status !== "done" && booking.status !== "cancelled" && booking.status !== "lapsed") return true;
    const endMs = msOf(booking.end);
    return endMs == null || endMs >= now - PRUNE_AFTER_MS;
  });
}

/** Write the calendar atomically (tmp + rename in the same directory). */
function writeCalendar(cal, path = schedulePath(), now = Date.now()) {
  const kept = pruneBookings(cal.bookings, now);
  const dir = dirname(path);
  try { mkdirSync(dir, { recursive: true }); } catch { /* exists or unwritable — the write reports it */ }
  const tmp = join(dir, `.crow-box-schedule.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, JSON.stringify({ version: CALENDAR_VERSION, bookings: kept }, null, 2) + "\n", { mode: 0o644 });
  renameSync(tmp, path);
  cal.bookings = kept;
}

// ---------------------------------------------------------------------------
// Approval reads (never written on read).

function approvalExpired(booking, now) {
  const createdMs = msOf(booking.created_at);
  return createdMs != null && now - createdMs > APPROVAL_TTL_MS;
}

function bookingForRead(booking, now) {
  if (booking && booking.approval && booking.approval.state === "pending" && approvalExpired(booking, now)) {
    return { ...booking, approval: { ...booking.approval, state: "declined", by: "expired" } };
  }
  return booking;
}

/**
 * A booking row as it reads: an `active` booking whose hold died with a reboot
 * reads as `lapsed` and occupies no time. Read-only (see `lapseStaleActives`
 * for the write paths).
 */
function bookingReadView(booking, now, ctx) {
  const view = bookingForRead(booking, now);
  return staleActive(view, view.id, ctx) ? { ...view, status: "lapsed" } : view;
}

/**
 * True when the booking's approval keeps it off the calendar. Only a DECLINED
 * approval withholds time — stored as declined, or pending past its 12 h TTL,
 * which reads as declined (the private engineering notes §7.10). A pending
 * booking occupies its slot exactly like an approved one, so nothing can take
 * the time it is waiting for.
 */
function approvalWithholdsTime(booking, now) {
  const state = bookingForRead(booking, now).approval;
  return !!(state && state.state === "declined");
}

/**
 * @param {{from?: number|string, to?: number|string, box?: string, path?: string, holdPath?: string, now?: number, bootId?: string|Function}} [options]
 *   `box` keeps only the bookings that include that box (default: every box;
 *   a legacy row without `box` is `local`). `holdPath` and `bootId` are the
 *   seams the stale-active check reads (defaults: `reservationPath()` and the
 *   kernel's boot id).
 * @returns {Object[]} bookings overlapping [from, to), sorted by start. A
 *   daily series expands into one entry per occurrence, with
 *   `<series id>@YYYY-MM-DD` ids. A pending approval older than the 12 h TTL
 *   reads as declined by "expired".
 */
export function listBookings({
  from, to, box, path = schedulePath(), holdPath, now = Date.now(), bootId,
} = {}) {
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  const rows = collectBookings(cal, { from, to, now, ctx });
  if (box == null || box === "") return rows;
  return rows.filter((row) => bookingBoxes(row).includes(box));
}

/** The read core. A recurring series expands into occurrences here. */
function collectBookings(cal, { from, to, now, ctx }) {
  const fromMs = from == null ? null : msOf(from);
  const toMs = to == null ? null : msOf(to);
  const out = [];
  for (const booking of cal.bookings) {
    if (!booking || typeof booking !== "object") continue;
    if (booking.recur) {
      const view = bookingForRead(booking, now);
      const lower = fromMs == null ? Math.max(msOf(booking.start) ?? now - PRUNE_AFTER_MS, now - PRUNE_AFTER_MS) : fromMs;
      const upper = toMs == null ? now + GAP_HORIZON_MS : toMs;
      for (const occ of expandSeries(view, lower, upper, ctx)) out.push(occurrenceEntry(view, occ));
      continue;
    }
    const view = bookingReadView(booking, now, ctx);
    const startMs = msOf(view.start);
    const endMs = msOf(view.end);
    if (startMs == null || endMs == null) continue;
    if (fromMs != null && endMs <= fromMs) continue;
    if (toMs != null && startMs >= toMs) continue;
    out.push(view);
  }
  out.sort((a, b) => (msOf(a.start) ?? 0) - (msOf(b.start) ?? 0));
  return out;
}

// ---------------------------------------------------------------------------
// Occupancy: live bookings, expanded series and the one active hold.

function splitOccurrenceId(id) {
  const text = typeof id === "string" ? id : "";
  const at = text.lastIndexOf("@");
  if (at <= 0 || at === text.length - 1) return null;
  return { seriesId: text.slice(0, at), key: text.slice(at + 1) };
}

/** The booking row an id names, plus the occurrence key when it names one. */
function resolveTarget(cal, id) {
  const text = id == null ? "" : String(id);
  const split = splitOccurrenceId(text);
  if (split) {
    const series = cal.bookings.find((entry) => entry && entry.id === split.seriesId && entry.recur);
    if (series) return { id: text, series, key: split.key, row: series };
  }
  const row = cal.bookings.find((entry) => entry && entry.id === text);
  if (!row) throw codeError("booking_not_found", `no booking ${text}`);
  return { id: text, series: row.recur ? row : null, key: null, row };
}

/**
 * One occurrence of a series, as a flat read-only view. Throws
 * `booking_not_found` for a date the series does not cover.
 */
function occurrenceView(series, key, now, ctx = null) {
  const view = bookingForRead(series, now);
  const rs = recurSpecOf(series.recur);
  const spec = rs && rs.spec;
  const day = parseDayKey(key);
  if (!spec || !day || !runsOn(rs, day.y, day.m, day.d)) throw codeError("booking_not_found", `no booking ${series.id}@${key}`);
  const bounds = occurrenceBounds(day.y, day.m, day.d, spec);
  const firstMs = msOf(series.start);
  if (firstMs != null && bounds.start < firstMs) {
    throw codeError("booking_not_found", `no booking ${series.id}@${key} (the series starts later)`);
  }
  if (typeof series.until === "string" && DATE_KEY_RE.test(series.until) && key > series.until) {
    throw codeError("booking_not_found", `no booking ${series.id}@${key} (the series ends earlier)`);
  }
  const overrides = view.occurrences && typeof view.occurrences === "object" ? view.occurrences : {};
  const override = overrides[key] && typeof overrides[key] === "object" ? overrides[key] : null;
  const storedEndMs = override ? msOf(override.end) : null;
  const endMs = storedEndMs != null && storedEndMs > bounds.end ? storedEndMs : bounds.end;
  let status = view.status === "cancelled"
    ? "cancelled"
    : (override && ALL_STATUSES.includes(override.status) ? override.status : "booked");
  if (ctx && override && status === "active"
      && staleActive({ status, active_boot_id: override.active_boot_id }, `${series.id}@${key}`, ctx)) {
    status = "lapsed";
  }
  return {
    key,
    start: bounds.start,
    end: endMs,
    status,
    approval: view.approval,
    activated_at: override && typeof override.activated_at === "string" ? override.activated_at : null,
  };
}

/**
 * A booking or occurrence flattened into the fields activation, renewal and
 * status changes need. `target` is "booking", "series" or "occurrence".
 */
function targetView(cal, id, now, ctx = null) {
  const target = resolveTarget(cal, id);
  if (target.key != null) {
    const occ = occurrenceView(target.series, target.key, now, ctx);
    const series = target.series;
    return {
      id: target.id,
      target: "occurrence",
      row: series,
      seriesId: series.id,
      key: target.key,
      owner: series.owner,
      mode: series.mode || "exclusive",
      kind: series.kind,
      reason: series.reason,
      allow: series.allow,
      job_id: series.job_id,
      gtt_mb: series.gtt_mb,
      host_ram_mb: series.host_ram_mb,
      hip_procs: series.hip_procs,
      approval: occ.approval,
      start: occ.start,
      end: occ.end,
      status: occ.status,
    };
  }
  const view = bookingReadView(target.row, now, ctx);
  const isSeries = !!target.row.recur;
  return {
    id: target.id,
    target: isSeries ? "series" : "booking",
    row: target.row,
    seriesId: isSeries ? target.row.id : null,
    key: null,
    owner: view.owner,
    mode: view.mode || "exclusive",
    kind: view.kind,
    reason: view.reason,
    allow: view.allow,
    job_id: view.job_id,
    gtt_mb: view.gtt_mb,
    host_ram_mb: view.host_ram_mb,
    hip_procs: view.hip_procs,
    approval: view.approval,
    start: msOf(view.start),
    end: msOf(view.end),
    status: view.status,
  };
}

/** True when the hold's `booking_id` names a booking (or occurrence) that lives. */
function holdNamesLiveBooking(cal, hold, now, ctx = null) {
  if (!hold || !hold.booking_id) return false;
  let target;
  try {
    target = resolveTarget(cal, hold.booking_id);
  } catch {
    return false;
  }
  if (target.key != null) {
    try {
      return LIVE_STATUSES.includes(occurrenceView(target.series, target.key, now, ctx).status);
    } catch {
      return false;
    }
  }
  return LIVE_STATUSES.includes(bookingReadView(target.row, now, ctx).status);
}

/**
 * Everything that occupies box time for queries over [from, to), as sorted
 * `{start, end, conflict}` intervals. `ignoreId` leaves one booking out (a
 * hold that names it is represented by it, not counted separately), which is
 * what an approval re-check needs: the booking being approved must not be
 * found in its own way. `ignoreIds` leaves a whole list out (an occurrence id
 * included) — the composed `hold` books over exactly the bookings it is about
 * to preempt, so nothing is destroyed before the new hold exists. Throws
 * `hold_corrupt` when the hold file cannot be read: guessing an interval for
 * it would be worse than refusing.
 */
function occupiedIntervals(cal, {
  now = Date.now(), holdPath, from = null, to = null, ignoreId = null, ignoreIds = null,
  bootId, ctx = null,
} = {}) {
  const context = ctx || calendarContext({ now, holdPath, bootId });
  const expandFrom = from == null ? now - PRUNE_AFTER_MS : from;
  const expandTo = to == null ? now + GAP_HORIZON_MS : to;
  const ignored = ignoreIds == null ? null : new Set(ignoreIds);
  const out = [];
  for (const booking of cal.bookings) {
    if (!booking || typeof booking !== "object") continue;
    if (ignoreId != null && booking.id === ignoreId) continue;
    if (ignored && ignored.has(booking.id)) continue;
    if (approvalWithholdsTime(booking, now)) continue;
    if (booking.recur) {
      const view = bookingForRead(booking, now);
      for (const occ of expandSeries(view, expandFrom, expandTo, context)) {
        if (!LIVE_STATUSES.includes(occ.status)) continue;
        if (ignored && ignored.has(`${view.id}@${occ.key}`)) continue;
        out.push({ start: occ.start, end: occ.end, boxes: bookingBoxes(view), conflict: occurrenceEntry(view, occ) });
      }
      continue;
    }
    const view = bookingReadView(booking, now, context);
    if (!LIVE_STATUSES.includes(view.status)) continue;
    const startMs = msOf(view.start);
    const endMs = msOf(view.end);
    if (startMs == null || endMs == null || endMs <= startMs) continue;
    out.push({ start: startMs, end: endMs, boxes: bookingBoxes(view), conflict: view });
  }
  const hold = readReservation({ path: holdPath || reservationPath(), now });
  if (hold && hold.corrupt) {
    throw codeError("hold_corrupt", "the box reservation file is unreadable; refusing to guess what it holds");
  }
  if (hold && !hold.corrupt) {
    if (!holdNamesLiveBooking(cal, hold, now, context)) {
      const endMs = msOf(hold.expires_at);
      const startedMs = msOf(hold.started_at);
      const startMs = startedMs == null ? now : startedMs;
      if (endMs != null && endMs > startMs) {
        out.push({
          start: startMs,
          end: endMs,
          // The hold file is this host's own: it occupies only `local`.
          boxes: [LOCAL_BOX],
          conflict: {
            id: hold.booking_id || null,
            owner: hold.owner,
            kind: hold.booking_id ? "hold" : "legacy-hold",
            start: iso(startMs),
            end: iso(endMs),
          },
        });
      }
    }
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

function assertFree(intervals, startMs, endMs, boxes = [LOCAL_BOX]) {
  for (const interval of intervals) {
    if (!sharesBox(interval.boxes || [LOCAL_BOX], boxes)) continue;
    if (startMs < interval.end && interval.start < endMs) throw new BookingConflictError(interval.conflict);
  }
}

/**
 * Defence in depth for approval: the booked slot (or every future occurrence of
 * a series) must still be free of every OTHER live booking and of the live
 * hold. The booking being approved is left out of what it is checked against,
 * and a cancelled or finished occurrence of its own series is not checked. The
 * same conflict machinery as `book` decides, so a blocker is named the same way
 * and an empty calendar always passes.
 */
function assertApprovalFree(cal, booking, { now = Date.now(), holdPath, bootId } = {}) {
  const ctx = calendarContext({ now, holdPath, bootId });
  const firstMs = msOf(booking.start);
  const lastMs = msOf(booking.end);
  const fromMs = Math.max(firstMs == null ? now - DAY_MS : firstMs, now - DAY_MS);
  const toMs = lastMs == null ? now + GAP_HORIZON_MS : lastMs + DAY_MS;
  const intervals = occupiedIntervals(cal, {
    ctx, now, holdPath, from: fromMs - DAY_MS, to: toMs, ignoreId: booking.id,
  });
  const boxes = bookingBoxes(booking);
  if (booking.recur) {
    for (const occ of expandSeries(bookingForRead(booking, now), fromMs, toMs, ctx)) {
      if (!LIVE_STATUSES.includes(occ.status) || occ.end <= now) continue;
      assertFree(intervals, occ.start, occ.end, boxes);
    }
    return;
  }
  if (firstMs == null || lastMs == null || lastMs <= firstMs) return;
  assertFree(intervals, firstMs, lastMs, boxes);
}

/**
 * The start of the first free gap of `minutes`, within 14 days of `after`,
 * counting only intervals that share one of `boxes`.
 */
function firstGap(intervals, minutes, afterMs, boxes = [LOCAL_BOX]) {
  const durationMs = Math.round(minutes * 60_000);
  const horizon = afterMs + GAP_HORIZON_MS;
  let cursor = afterMs;
  for (const interval of intervals) {
    if (!sharesBox(interval.boxes || [LOCAL_BOX], boxes)) continue;
    if (interval.end <= cursor) continue;
    if (interval.start >= cursor + durationMs) return cursor;
    cursor = Math.max(cursor, interval.end);
  }
  if (cursor + durationMs <= horizon) return cursor;
  throw codeError("no_gap", `no free gap of ${minutes} min within 14 days of ${iso(afterMs)}`);
}

/**
 * @param {{minutes: number, after: number, box?: string, path?: string, holdPath?: string, now?: number}} options
 * @returns {number} the start (epoch ms) of the first free gap of at least
 *   `minutes` at or after `after`, on `box` (default `local`). Throws `{code: "no_gap"}` when the 14 day
 *   horizon holds nothing.
 */
export function findGap({
  minutes, after = Date.now(), box = LOCAL_BOX, path = schedulePath(), holdPath, now = Date.now(), bootId,
} = {}) {
  const mins = positiveMinutes(minutes, "findGap");
  const afterMs = msOf(after);
  if (afterMs == null) throw badBooking("findGap: after must be a time in epoch ms");
  const cal = readCalendar(path);
  const intervals = occupiedIntervals(cal, {
    now, holdPath, bootId, from: afterMs - DAY_MS, to: afterMs + GAP_HORIZON_MS,
  });
  return firstGap(intervals, mins, afterMs, [box || LOCAL_BOX]);
}

// ---------------------------------------------------------------------------
// Writes. Each public function is a lock-free `…Locked` core (the caller
// holds the one lock) plus a wrapper that takes it once. The lock is not
// re-entrant, so a composed operation must call the core directly.

/** The first occurrence at or after `now`, as bounds plus the local date. */
function firstOccurrenceAtOrAfter(rs, now) {
  const spec = rs.spec;
  const cursor = new Date(now);
  let y = cursor.getFullYear();
  let m = cursor.getMonth();
  let d = cursor.getDate();
  for (let i = 0; i < 10; i += 1) {
    const bounds = occurrenceBounds(y, m, d, spec);
    if (runsOn(rs, y, m, d) && bounds.start >= now) return { ...bounds, y, m, d };
    const next = new Date(y, m, d + 1);
    y = next.getFullYear();
    m = next.getMonth();
    d = next.getDate();
  }
  throw badBooking("book: could not place the first occurrence");
}

/**
 * Create a booking. Caller holds the lock.
 *
 * `start` is epoch ms, "now" (the `now` clock) or "asap" (the first free gap
 * long enough). Adjacent intervals are free; an evict booking is not exempt
 * from conflicts. Throws BookingConflictError naming the blocker. A beside
 * booking needs a positive `gtt_mb` and `host_ram_mb` (or it reserves
 * nothing): without both it is refused with `beside_needs_footprint`.
 *
 * `ignoreIds` leaves those bookings (or `<series id>@<day>` occurrences) out
 * of the conflict check, so a composed `hold` can book the time it is about to
 * preempt without destroying anything first.
 *
 * A `daily` (or `weekly: "Mon,Wed 19:00-21:00"`) window creates ONE series row instead: `start` is the first
 * occurrence at or after `now`, `end` is null (open-ended) or the last
 * occurrence's end on or before `until`, and `start` / `minutes` are ignored.
 */
export function bookLocked({
  owner, kind, mode = "exclusive", start, minutes, reason = "", allow = [],
  gtt_mb, host_ram_mb, hip_procs, evict = [], needs_approval = false,
  daily, weekly, until, job_id, created_by, ignoreIds = [], now = Date.now(), path = schedulePath(), holdPath,
  bootId,
  box, boxes, prod_impact, prod_note, ci_pause, deadman, gates, attended, keys, notes, requested_by,
} = {}) {
  const who = typeof owner === "string" ? owner.trim() : "";
  if (!who) throw badBooking("book: owner is required");
  if (!BOOKING_KINDS.includes(kind)) throw badBooking(`book: kind must be one of ${BOOKING_KINDS.join(" | ")}`);
  if (!BOOKING_MODES.includes(mode)) throw badBooking(`book: mode must be one of ${BOOKING_MODES.join(" | ")}`);
  // A beside booking reserves part of the card for a job: without both numbers
  // it reserves nothing, and the gate could not size a start beside it.
  if (mode === "beside" && !(optionalNumber(gtt_mb) > 0 && optionalNumber(host_ram_mb) > 0)) {
    throw besideNeedsFootprint("book");
  }
  const extras = validateExtras({
    box, boxes, prod_impact, prod_note, ci_pause, deadman, gates, attended, keys, notes, requested_by,
  }, listBoxes({ path }).map((b) => b.id));
  const bookBoxes = extras.boxes || [extras.box];
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const hasDaily = daily != null && daily !== "";
  const hasWeekly = weekly != null && weekly !== "";
  if (hasDaily && hasWeekly) throw badBooking("book: give daily or weekly, not both");
  const dailySpec = hasDaily ? parseDaily(daily) : null;
  if (hasDaily && !dailySpec) throw badBooking("book: daily must be \"HH:MM-HH:MM\"");
  const weeklySpec = hasWeekly ? parseWeekly(weekly) : null;
  if (hasWeekly && !weeklySpec) throw badBooking("book: weekly must be \"Mon,Wed 19:00-21:00\"");
  // The series, if any: the recur object stored on the row.
  const recur = dailySpec
    ? { daily: String(daily).trim().replace(/\s+/g, "") }
    : (weeklySpec ? { weekly: weeklySpec.text } : null);
  const rs = recur ? recurSpecOf(recur) : null;
  const mins = rs ? null : positiveMinutes(minutes, "book");
  const durationMs = mins == null ? null : Math.round(mins * 60_000);

  let startMs;
  let endMs;
  let untilKey = null;
  if (rs) {
    if (until != null && until !== "") {
      const text = String(until);
      if (!parseDayKey(text)) throw badBooking("book: until must be a \"YYYY-MM-DD\" local date");
      untilKey = text;
    }
    const first = firstOccurrenceAtOrAfter(rs, now);
    const firstKey = localDayKey(first.start);
    if (untilKey != null && untilKey < firstKey) {
      throw badBooking(`book: until ${untilKey} is before the first occurrence ${firstKey}`);
    }
    let lastDay = untilKey != null ? parseDayKey(untilKey) : null;
    // A weekly series ends on its last running day on or before `until`.
    for (let back = 0; lastDay && back < 7 && !runsOn(rs, lastDay.y, lastDay.m, lastDay.d); back += 1) {
      const prev = new Date(lastDay.y, lastDay.m, lastDay.d - 1);
      lastDay = { y: prev.getFullYear(), m: prev.getMonth(), d: prev.getDate() };
    }
    const lastBounds = lastDay ? occurrenceBounds(lastDay.y, lastDay.m, lastDay.d, rs.spec) : null;
    if (lastBounds && lastBounds.end <= first.start) {
      throw badBooking(`book: until ${untilKey} leaves no occurrence after ${localDayKey(first.start)}`);
    }
    startMs = first.start;
    endMs = lastBounds == null ? null : lastBounds.end;
    const checkToMs = endMs == null ? now + GAP_HORIZON_MS : endMs;
    const intervals = occupiedIntervals(cal, {
      now, holdPath, bootId, from: startMs - DAY_MS, to: checkToMs + DAY_MS, ignoreIds,
    });
    const draft = {
      id: "draft", start: iso(startMs), recur, until: untilKey, occurrences: {},
    };
    for (const occ of expandSeries(draft, startMs - DAY_MS, checkToMs + DAY_MS)) {
      assertFree(intervals, occ.start, occ.end, bookBoxes);
    }
  } else if (start === "now" || start === "asap") {
    const intervals = occupiedIntervals(cal, {
      now, holdPath, bootId, from: now - DAY_MS, to: now + GAP_HORIZON_MS, ignoreIds,
    });
    if (start === "now") startMs = now;
    else startMs = firstGap(intervals, mins, now, bookBoxes);
    endMs = startMs + durationMs;
    assertFree(intervals, startMs, endMs, bookBoxes);
  } else {
    startMs = msOf(start);
    if (startMs == null) throw badBooking("book: start must be epoch ms, \"now\" or \"asap\"");
    endMs = startMs + durationMs;
    const intervals = occupiedIntervals(cal, {
      now, holdPath, bootId, from: startMs - DAY_MS, to: endMs + DAY_MS, ignoreIds,
    });
    assertFree(intervals, startMs, endMs, bookBoxes);
  }

  const evictList = stringList(evict);
  const booking = {
    id: newBookingId(),
    owner: who,
    kind,
    mode,
    start: iso(startMs),
    end: endMs == null ? null : iso(endMs),
    reason: String(reason || ""),
    allow: stringList(allow),
    evict: evictList,
    approval: { state: evictList.length > 0 || needs_approval === true ? "pending" : "not_needed" },
    status: "booked",
    created_by: created_by == null ? who : String(created_by),
    created_at: iso(now),
  };
  Object.assign(booking, extras);
  if (rs) {
    booking.recur = recur;
    if (untilKey != null) booking.until = untilKey;
    booking.occurrences = {};
  }
  const gttMb = optionalNumber(gtt_mb);
  const hostRamMb = optionalNumber(host_ram_mb);
  const hipProcs = optionalNumber(hip_procs);
  if (gttMb != null) booking.gtt_mb = gttMb;
  if (hostRamMb != null) booking.host_ram_mb = hostRamMb;
  if (hipProcs != null) booking.hip_procs = hipProcs;
  if (typeof job_id === "string" && job_id !== "") booking.job_id = job_id;

  cal.bookings.push(booking);
  writeCalendar(cal, path, now);
  return booking;
}

/** Take the lock once and book. */
export function book(options = {}) {
  return withReservationLock(() => bookLocked(options), lockOptions(options));
}

/**
 * Cancel a booking: its owner, or `force`, may do it. Caller holds the lock.
 * An occurrence id cancels only that day; the series id cancels the series.
 * @returns the cancelled booking (an occurrence entry for an occurrence id).
 */
export function cancelBookingLocked(id, {
  owner, force = false, now = Date.now(), path = schedulePath(), holdPath, bootId,
} = {}) {
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const target = resolveTarget(cal, id);
  const bookedBy = target.key != null ? target.series.owner : target.row.owner;
  if (!force && String(bookedBy || "") !== String(owner || "")) {
    throw codeError("booking_not_owner", `booking ${id} belongs to ${bookedBy}`);
  }
  if (target.key != null) {
    const occ = occurrenceView(target.series, target.key, now, ctx);
    const series = target.series;
    if (!series.occurrences || typeof series.occurrences !== "object") series.occurrences = {};
    series.occurrences[target.key] = { ...(series.occurrences[target.key] || {}), status: "cancelled" };
    writeCalendar(cal, path, now);
    const entry = occurrenceEntry(series, { ...occ, status: "cancelled" });
    return entry;
  }
  target.row.status = "cancelled";
  writeCalendar(cal, path, now);
  return target.row;
}

/** Take the lock once and cancel. */
export function cancelBooking(id, options = {}) {
  return withReservationLock(() => cancelBookingLocked(id, options), lockOptions(options));
}

/**
 * Clear or refuse a pending approval. Caller holds the lock. An approval is
 * per series: an occurrence id resolves to its series row. Approving also
 * re-checks that the slot is still free (see `assertApprovalFree`) and throws
 * `BookingConflictError` naming the blocker, leaving the request pending, when
 * it is not.
 */
function decideApprovalLocked(id, state, {
  by = "owner", now = Date.now(), path = schedulePath(), holdPath, bootId,
} = {}) {
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const target = resolveTarget(cal, id);
  // Approval is per series: an occurrence id resolves to its series row.
  const booking = target.series || target.row;
  if (target.key != null) occurrenceView(target.series, target.key, now, ctx);
  if (!booking.approval || booking.approval.state !== "pending") {
    throw codeError("booking_approval_not_pending", `booking ${id} has no pending approval`);
  }
  // A stale request may still be declined, but never approved.
  if (state === "approved" && approvalExpired(booking, now)) {
    throw codeError("booking_approval_expired", `booking ${id}'s approval is older than 12 h`);
  }
  // Clearing the approval is what lets the booking take the box, so the time it
  // names is re-checked under this same lock before anything is written.
  if (state === "approved") assertApprovalFree(cal, booking, { now, holdPath, bootId });
  booking.approval = { ...booking.approval, state, by: String(by), at: iso(now) };
  writeCalendar(cal, path, now);
  return booking;
}

/**
 * Approve a pending booking. Caller holds the lock. Refuses with
 * `BookingConflictError` (leaving the approval pending) when another live
 * booking or the live hold took the slot while the request waited.
 */
export function approveBookingLocked(id, options = {}) {
  return decideApprovalLocked(id, "approved", options);
}

/** Decline a pending booking. Caller holds the lock. */
export function declineBookingLocked(id, options = {}) {
  return decideApprovalLocked(id, "declined", options);
}

/** Take the lock once and approve. */
export function approveBooking(id, options = {}) {
  return withReservationLock(() => approveBookingLocked(id, options), lockOptions(options));
}

/** Take the lock once and decline. */
export function declineBooking(id, options = {}) {
  return withReservationLock(() => declineBookingLocked(id, options), lockOptions(options));
}

/**
 * The start (ms) of the next booked/active booking or occurrence after
 * `view`'s own, or Infinity. This is the wall a renewal may not run into.
 */
function nextLiveStartAfter(cal, view, now, ctx = null) {
  const from = view.start;
  if (from == null) return Infinity;
  let next = Infinity;
  const mine = bookingBoxes(view.row);
  for (const booking of cal.bookings) {
    if (!booking || typeof booking !== "object") continue;
    if (!sharesBox(bookingBoxes(booking), mine)) continue;
    if (approvalWithholdsTime(booking, now)) continue;
    if (booking.recur) {
      for (const occ of expandSeries(bookingForRead(booking, now), from, from + GAP_HORIZON_MS + DAY_MS, ctx)) {
        if (!LIVE_STATUSES.includes(occ.status)) continue;
        if (view.target === "occurrence" && booking.id === view.seriesId && occ.key === view.key) continue;
        if (occ.start >= from && occ.start < next) next = occ.start;
      }
      continue;
    }
    const row = bookingReadView(booking, now, ctx);
    if (!LIVE_STATUSES.includes(row.status)) continue;
    if (view.target === "booking" && booking.id === view.id) continue;
    const startMs = msOf(row.start);
    if (startMs != null && startMs >= from && startMs < next) next = startMs;
  }
  return next;
}

/**
 * Turn a booking (or one occurrence of a series) into the active hold.
 * Caller holds the lock — this is the second half of `book + activate`.
 *
 * Refuses with `booking_not_approved` (pending or declined approval),
 * `booking_not_started`, `booking_ended`, `booking_not_owner` or
 * `booking_not_active_status`; re-activating one's own active booking is
 * allowed. A `HoldConflictError` from the hold layer propagates untouched.
 *
 * `takeOver` passes through to the hold layer: the caller has already decided
 * that a foreign hold may be replaced (the composed `hold`, which preempts a
 * `gpujob:` job). It makes the replacement one atomic rename, so there is no
 * moment with no hold at all.
 *
 * @returns the hold record written.
 */
export function activateBookingLocked(id, {
  owner, now = Date.now(), force = false, takeOver = false, path = schedulePath(), holdPath, bootId,
} = {}) {
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const view = targetView(cal, id, now, ctx);
  if (view.target === "series") {
    throw codeError("booking_needs_occurrence", `booking ${id} is a daily series; name the occurrence (${id}@YYYY-MM-DD)`);
  }
  // The hold file is this host's own. A booking for another box must never
  // write it; the enforcement mirror for those boxes is a later change.
  if (bookingBoxes(view.row).some((box) => box !== LOCAL_BOX)) {
    throw codeError("box_not_local", `booking ${id} is for a box other than this one; it cannot be activated here`);
  }
  const state = view.approval && view.approval.state;
  if (state === "pending" || state === "declined") {
    throw codeError("booking_not_approved", `booking ${id} is not approved (${state}); the owner has to approve it first`);
  }
  if (view.start == null || now < view.start) {
    throw codeError("booking_not_started", `booking ${id} starts at ${view.start == null ? "?" : iso(view.start)}`);
  }
  if (view.end == null || now >= view.end) {
    throw codeError("booking_ended", `booking ${id} ended at ${view.end == null ? "?" : iso(view.end)}`);
  }
  if (String(owner || "") !== String(view.owner || "")) {
    throw codeError("booking_not_owner", `booking ${id} belongs to ${view.owner}`);
  }
  if (!LIVE_STATUSES.includes(view.status)) {
    throw codeError("booking_not_active_status", `booking ${id} is ${view.status} and cannot be activated`);
  }
  const hold = _activateHoldLocked({
    owner: view.owner,
    reason: view.reason,
    minutes: (view.end - now) / 60000,
    allow: Array.isArray(view.allow) ? view.allow : [],
    mode: view.mode,
    kind: view.kind,
    booking_id: view.id,
    job_id: view.job_id,
    gtt_mb: view.gtt_mb,
    host_ram_mb: view.host_ram_mb,
    hip_procs: view.hip_procs,
    force,
    takeOver,
    now,
    path: holdPath || reservationPath(),
  });
  if (view.target === "occurrence") {
    const series = view.row;
    if (!series.occurrences || typeof series.occurrences !== "object") series.occurrences = {};
    series.occurrences[view.key] = {
      ...(series.occurrences[view.key] || {}),
      status: "active",
      activated_at: iso(now),
      active_boot_id: currentBootId(bootId),
    };
  } else {
    view.row.status = "active";
    // The boot this activation happened under: the hold lives on tmpfs, so a
    // later boot can tell this row's hold is gone (see `staleActive`).
    view.row.active_boot_id = currentBootId(bootId);
  }
  writeCalendar(cal, path, now);
  return hold;
}

/** Take the lock once and activate a booking. @returns the hold record. */
export function activateBooking(id, options = {}) {
  return withReservationLock(() => activateBookingLocked(id, options), lockOptions(options));
}

/**
 * Extend the caller's own hold from a booking and move the booking's end with
 * it. Caller holds the lock. `notAfter` is the next booked/active start, so a
 * lease can never run into the booking behind it.
 *
 * The live hold must name THIS booking (or this occurrence) and belong to
 * `owner`, and the booking must still be booked or active: a hold that names
 * another booking is not this one's to extend.
 *
 * @returns the hold record written.
 * @throws RangeError("renew_past_next_booking") and HoldConflictError props.
 */
export function renewBookingLocked(id, {
  owner, minutes, now = Date.now(), force = false, path = schedulePath(), holdPath, bootId,
} = {}) {
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const view = targetView(cal, id, now, ctx);
  if (view.target === "series") {
    throw codeError("booking_needs_occurrence", `booking ${id} is a daily series; name the occurrence (${id}@YYYY-MM-DD)`);
  }
  if (!LIVE_STATUSES.includes(view.status)) {
    throw codeError("booking_not_active_status", `booking ${id} is ${view.status} and cannot be renewed`);
  }
  // The lease belongs to the hold this booking NAMES: a hold that names another
  // booking (or none) is not this booking's to renew, however its owner reads.
  const holdFile = holdPath || reservationPath();
  const current = readReservation({ path: holdFile, now });
  if (current && !current.corrupt) {
    if (String(owner || "") !== String(current.owner || "")) {
      throw new HoldConflictError(current.owner, { expires_at: current.expires_at });
    }
    if (current.booking_id !== view.id) {
      throw new HoldConflictError(current.owner, {
        expires_at: current.expires_at,
        message: `the live hold names booking ${current.booking_id || "none"}, not ${id}`,
      });
    }
  }
  const notAfter = nextLiveStartAfter(cal, view, now, ctx);
  const hold = _renewHoldLocked({
    owner, minutes, now, notAfter, force, path: holdFile,
  });
  const expiresMs = msOf(hold.expires_at);
  if (expiresMs != null && (view.end == null || expiresMs > view.end)) {
    if (view.target === "occurrence") {
      const series = view.row;
      if (!series.occurrences || typeof series.occurrences !== "object") series.occurrences = {};
      series.occurrences[view.key] = { ...(series.occurrences[view.key] || {}), end: iso(expiresMs) };
    } else {
      view.row.end = iso(expiresMs);
    }
    writeCalendar(cal, path, now);
  }
  return hold;
}

/** Take the lock once and renew from a booking. @returns the hold record. */
export function renewBooking(id, options = {}) {
  return withReservationLock(() => renewBookingLocked(id, options), lockOptions(options));
}

/**
 * Set a booking's status outright (the runner marks a job `done` or `lapsed`
 * this way). Accepts a booking, a series or one occurrence id. Caller holds
 * the lock.
 */
export function setBookingStatusLocked(id, status, {
  path = schedulePath(), now = Date.now(), holdPath, bootId,
} = {}) {
  if (!ALL_STATUSES.includes(status)) {
    throw new TypeError(`status must be one of ${ALL_STATUSES.join(" | ")}`);
  }
  const cal = readCalendar(path);
  const ctx = calendarContext({ now, holdPath, bootId });
  lapseStaleActives(cal, ctx);
  const target = resolveTarget(cal, id);
  // Setting a row `active` is an activation too: record the boot it happened
  // under, so a hold that does not survive the next reboot can be told apart.
  const boot = status === "active" ? currentBootId(bootId) : undefined;
  if (target.key != null) {
    const occ = occurrenceView(target.series, target.key, now, ctx);
    const series = target.series;
    if (!series.occurrences || typeof series.occurrences !== "object") series.occurrences = {};
    series.occurrences[target.key] = {
      ...(series.occurrences[target.key] || {}), status, ...(boot === undefined ? {} : { active_boot_id: boot }),
    };
    writeCalendar(cal, path, now);
    return occurrenceEntry(series, { ...occ, status });
  }
  target.row.status = status;
  if (boot !== undefined) target.row.active_boot_id = boot;
  writeCalendar(cal, path, now);
  return target.row;
}

/** Take the lock once and set a booking's status. */
export function setBookingStatus(id, status, options = {}) {
  return withReservationLock(() => setBookingStatusLocked(id, status, options), lockOptions(options));
}
