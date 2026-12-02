// tests/box-schedule-reboot.test.js
//
// An `active` booking whose hold did not survive a reboot must stop occupying
// time. The hold lives on tmpfs (`/run/user/<uid>/crow-box-reservation.json`)
// and is gone after a boot, so the calendar records the kernel boot id an
// activation happened under (`active_boot_id`) and reads an active row whose
// boot id is another boot's — with no hold file naming it — as `lapsed`.
//
// Everything here runs against temp paths and an injected boot id (the
// `bootId` option, or CROW_BOOT_ID_PATH for the CLI child), so no test can
// touch the real /run/user or ~/.local/state.

process.env.TZ = "America/Chicago";

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  book, listBookings, findGap, activateBooking, setBookingStatus, schedulePath,
} from "../servers/gateway/box-schedule.js";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(REPO, "scripts", "ops", "box-reserve.mjs");

const DIR = mkdtempSync(join(tmpdir(), "box-schedule-reboot-"));
const SCHEDULE = join(DIR, "box-schedule.json");
const HOLD = join(DIR, "box-reservation.json");
const BOOT_PATH = join(DIR, "boot_id");
const LOCK = join(DIR, "crow-box-schedule.lock");
process.env.CROW_BOX_SCHEDULE_PATH = SCHEDULE;
process.env.CROW_BOX_RESERVATION_PATH = HOLD;
process.env.CROW_BOOT_ID_PATH = BOOT_PATH;

const BASE = Date.parse("2026-10-27T00:00:00Z");
/** A fixed UTC clock: `at(13, 5)` is 13:05 on that day. */
const at = (h, m = 0) => BASE + h * 3_600_000 + m * 60_000;
const iso = (ms) => new Date(ms).toISOString();

/** Local wall-clock ms. */
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

/** A clean calendar, no hold, and a readable "current" boot id file. */
function fresh() {
  for (const p of [SCHEDULE, HOLD, LOCK]) {
    try { unlinkSync(p); } catch (err) { if (!err || err.code !== "ENOENT") throw err; }
  }
  writeFileSync(BOOT_PATH, "boot-current\n");
}

/** The calendar file as it is on disk, for the stored row itself. */
function calendarRow(id) {
  const raw = JSON.parse(readFileSync(SCHEDULE, "utf8"));
  return raw.bookings.find((b) => b && b.id === id);
}

function read(now, bootId) {
  return listBookings({ now, path: SCHEDULE, holdPath: HOLD, bootId });
}

/**
 * A booking 13:00-15:00 activated under `bootId` at 13:05 (its hold file is
 * written by the activation, the way a real hold is).
 */
function seedActive({ bootId = "boot-a", start = at(13), minutes = 120, activateAt = at(13, 5) } = {}) {
  fresh();
  const booking = book({
    owner: "alex", kind: "window", start, minutes, now: at(9), path: SCHEDULE, holdPath: HOLD,
  });
  activateBooking(booking.id, {
    owner: "alex", now: activateAt, path: SCHEDULE, holdPath: HOLD, bootId,
  });
  return booking;
}

// ---------------------------------------------------------------------------
// Recording the boot an activation happened under.

test("activation records the injected boot id on the booking", () => {
  const b = seedActive({ bootId: "boot-a" });
  const row = calendarRow(b.id);
  assert.equal(row.status, "active");
  assert.equal(row.active_boot_id, "boot-a");
  const [readBack] = read(at(13, 10), "boot-a");
  assert.equal(readBack.status, "active");
});

test("activation records the injected boot id on a series occurrence", () => {
  fresh();
  const now = local(2026, 10, 27, 12);
  const series = book({
    owner: "pi-lab-nightly-audit", kind: "audit", mode: "exclusive",
    daily: "02:15-04:15", now, path: SCHEDULE, holdPath: HOLD,
  });
  const dayKey = "2026-10-28";
  const occId = `${series.id}@${dayKey}`;
  const hold = activateBooking(occId, {
    owner: "pi-lab-nightly-audit", now: local(2026, 10, 28, 2, 30),
    path: SCHEDULE, holdPath: HOLD, bootId: "boot-a",
  });
  assert.equal(hold.booking_id, occId);
  const row = calendarRow(series.id);
  assert.equal(row.occurrences[dayKey].status, "active");
  assert.equal(row.occurrences[dayKey].active_boot_id, "boot-a");
});

// ---------------------------------------------------------------------------
// Reading a stale active row: lapsed, occupying nothing.

test("after a reboot with the hold file gone the booking reads lapsed and its time is free", () => {
  const b = seedActive({ bootId: "boot-a" });
  // The reboot: tmpfs is empty and the kernel boot id changed.
  unlinkSync(HOLD);
  const before = readFileSync(SCHEDULE, "utf8");
  const [row] = read(at(13, 10), "boot-b");
  assert.equal(row.status, "lapsed");
  // A pure read never writes the calendar.
  assert.equal(readFileSync(SCHEDULE, "utf8"), before, "the read did not touch the file");
  // The whole window is a free gap again.
  assert.equal(
    findGap({ minutes: 60, after: at(13, 10), now: at(13, 10), path: SCHEDULE, holdPath: HOLD, bootId: "boot-b" }),
    at(13, 10),
  );
  // A new exclusive booking over the same time succeeds, and the locked write
  // it makes persists the lapse.
  const taken = book({
    owner: "sam", kind: "window", start: at(13, 30), minutes: 60,
    now: at(13, 10), path: SCHEDULE, holdPath: HOLD, bootId: "boot-b",
  });
  assert.match(taken.id, /^bk_[0-9a-f]{12}$/);
  assert.equal(taken.status, "booked");
  assert.equal(calendarRow(b.id).status, "lapsed", "the lapse is persisted by the write");
});

test("a hold file that still names the booking keeps it active and it still conflicts", () => {
  const b = seedActive({ bootId: "boot-a" });
  // The hold file survived (only the boot changed): the row still stands.
  const [row] = read(at(13, 10), "boot-b");
  assert.equal(row.status, "active");
  let err;
  try {
    book({
      owner: "sam", kind: "window", start: at(13, 30), minutes: 30,
      now: at(13, 10), path: SCHEDULE, holdPath: HOLD, bootId: "boot-b",
    });
  } catch (e) { err = e; }
  assert.equal(err && err.code, "booking_conflict");
  assert.equal(err.conflict.id, b.id);
  assert.equal(calendarRow(b.id).status, "active");
});

test("a hold file naming ANOTHER booking does not save the row from lapsing", () => {
  const b = seedActive({ bootId: "boot-a" });
  // A different hold file (fresh path, so the one-entry read cache cannot
  // answer for the activation's record) naming a booking that is not this one.
  const otherHold = join(DIR, "other-reservation.json");
  writeFileSync(otherHold, JSON.stringify({
    owner: "runner",
    reason: "someone else",
    started_at: iso(at(13)),
    expires_at: iso(at(15)),
    allow: [],
    booking_id: "bk_0000000000aa",
  }) + "\n");
  const rows = listBookings({
    now: at(13, 10), path: SCHEDULE, holdPath: otherHold, bootId: "boot-b",
  });
  assert.equal(rows.find((row) => row.id === b.id).status, "lapsed");
  unlinkSync(otherHold);
});

test("the same boot id with the hold file gone stays active (no reboot, not our case)", () => {
  const b = seedActive({ bootId: "boot-a" });
  unlinkSync(HOLD);
  const [row] = read(at(13, 10), "boot-a");
  assert.equal(row.status, "active");
  let err;
  try {
    book({
      owner: "sam", kind: "window", start: at(13, 30), minutes: 30,
      now: at(13, 10), path: SCHEDULE, holdPath: HOLD, bootId: "boot-a",
    });
  } catch (e) { err = e; }
  assert.equal(err && err.code, "booking_conflict");
  assert.equal(calendarRow(b.id).status, "active");
});

test("a legacy active row with no active_boot_id stays active", () => {
  fresh();
  const legacy = {
    id: "bk_00000000a1e1", owner: "alex", kind: "window", mode: "exclusive",
    start: iso(at(13)), end: iso(at(15)),
    reason: "", allow: [], evict: [], approval: { state: "not_needed" },
    status: "active", created_by: "alex", created_at: iso(at(9)),
  };
  writeFileSync(SCHEDULE, JSON.stringify({ version: 1, bookings: [legacy] }, null, 2) + "\n");
  const [row] = read(at(13, 10), "boot-b");
  assert.equal(row.status, "active");
  let err;
  try {
    book({
      owner: "sam", kind: "window", start: at(13, 30), minutes: 30,
      now: at(13, 10), path: SCHEDULE, holdPath: HOLD, bootId: "boot-b",
    });
  } catch (e) { err = e; }
  assert.equal(err && err.code, "booking_conflict");
});

test("an unreadable current boot id leaves an active booking alone", () => {
  const b = seedActive({ bootId: "boot-a" });
  unlinkSync(HOLD);
  // A boot id that cannot be read is not evidence of a reboot.
  assert.equal(read(at(13, 10), () => null)[0].status, "active");
  const saved = process.env.CROW_BOOT_ID_PATH;
  process.env.CROW_BOOT_ID_PATH = join(DIR, "no-such-boot-id-file");
  try {
    assert.equal(read(at(13, 10))[0].status, "active");
    let err;
    try {
      book({
        owner: "sam", kind: "window", start: at(13, 30), minutes: 30,
        now: at(13, 10), path: SCHEDULE, holdPath: HOLD,
      });
    } catch (e) { err = e; }
    assert.equal(err && err.code, "booking_conflict");
  } finally {
    process.env.CROW_BOOT_ID_PATH = saved;
  }
  assert.equal(calendarRow(b.id).status, "active");
});

test("a daily-series occurrence that is active, rebooted and has no hold lapses", () => {
  fresh();
  const now = local(2026, 10, 27, 12);
  const series = book({
    owner: "pi-lab-nightly-audit", kind: "audit", mode: "exclusive",
    daily: "02:15-04:15", now, path: SCHEDULE, holdPath: HOLD,
  });
  const dayKey = "2026-10-28";
  const occId = `${series.id}@${dayKey}`;
  activateBooking(occId, {
    owner: "pi-lab-nightly-audit", now: local(2026, 10, 28, 2, 30),
    path: SCHEDULE, holdPath: HOLD, bootId: "boot-a",
  });
  // The reboot: no hold file, a different boot.
  unlinkSync(HOLD);
  const seen = listBookings({
    from: local(2026, 10, 28), to: local(2026, 10, 29), now: local(2026, 10, 28, 2, 40),
    path: SCHEDULE, holdPath: HOLD, bootId: "boot-b",
  });
  assert.equal(seen.find((entry) => entry.id === occId).status, "lapsed");
  // The dead occurrence's window is free, and the write persists the lapse.
  const taken = book({
    owner: "sam", kind: "manual", start: local(2026, 10, 28, 3), minutes: 20,
    now: local(2026, 10, 28, 2, 40), path: SCHEDULE, holdPath: HOLD, bootId: "boot-b",
  });
  assert.match(taken.id, /^bk_[0-9a-f]{12}$/);
  assert.equal(calendarRow(series.id).occurrences[dayKey].status, "lapsed");
  assert.equal(calendarRow(series.id).status, "booked", "the series itself is untouched");
});

test("setBookingStatus(…, \"active\") also records the boot, so it can lapse after a reboot", () => {
  fresh();
  const b = book({
    owner: "alex", kind: "window", start: at(13), minutes: 120, now: at(9),
    path: SCHEDULE, holdPath: HOLD,
  });
  setBookingStatus(b.id, "active", { now: at(13, 5), path: SCHEDULE, bootId: "boot-a" });
  assert.equal(calendarRow(b.id).active_boot_id, "boot-a");
  assert.equal(read(at(13, 10), "boot-b")[0].status, "lapsed");
});

// ---------------------------------------------------------------------------
// The operator's CLI: `box-reserve hold` over the dead booking a reboot left.

test("box-reserve hold succeeds over a stale active booking left by a previous boot", () => {
  const scratch = mkdtempSync(join(tmpdir(), "box-reserve-reboot-"));
  const holdPath = join(scratch, "reservation.json");
  const schedPath = join(scratch, "box-schedule.json");
  const bootPath = join(scratch, "boot_id");
  writeFileSync(bootPath, "boot-a\n");
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        CROW_BOX_RESERVATION_PATH: holdPath,
        CROW_BOX_SCHEDULE_PATH: schedPath,
        CROW_BOOT_ID_PATH: bootPath,
      },
      encoding: "utf8",
    });
    return { code: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
  };

  const first = run("hold", "--owner", "alex", "--reason", "serving dsv4 tonight", "--minutes", "120");
  assert.equal(first.code, 0, first.err);
  const booked = JSON.parse(readFileSync(schedPath, "utf8")).bookings;
  assert.equal(booked.length, 1);
  assert.equal(booked[0].status, "active");
  assert.equal(booked[0].active_boot_id, "boot-a");

  // The reboot: the tmpfs hold is gone and the kernel boot id changed.
  unlinkSync(holdPath);
  writeFileSync(bootPath, "boot-b\n");

  const second = run("hold", "--owner", "sam", "--reason", "after the reboot", "--minutes", "60");
  assert.equal(second.code, 0, second.err);
  assert.equal(JSON.parse(readFileSync(holdPath, "utf8")).owner, "sam");

  const cal = JSON.parse(run("calendar", "--json").out);
  const old = cal.find((entry) => entry.owner === "alex");
  assert.equal(old.status, "lapsed", "the dead booking no longer occupies its window");
  const fresh = cal.find((entry) => entry.owner === "sam");
  assert.equal(fresh.status, "active");
});

// ---------------------------------------------------------------------------
// An error examining the hold file is not evidence that the hold is gone.

// Appended imports (the file above is append-only).
import { mkdirSync, chmodSync, statSync } from "node:fs";

/** The errno code stat'ing `p` fails with, or null when the stat succeeds. */
function statCode(p) {
  try { statSync(p); return null; } catch (err) { return (err && err.code) || "unknown"; }
}

test("a hold path that errors with anything other than ENOENT keeps the booking active", () => {
  const b = seedActive({ bootId: "boot-a" });
  // The hold file IS there and names this booking, but examining its path fails
  // with something other than ENOENT: EACCES from a mode-0000 directory where
  // mode bits are honoured, or ENOTDIR (the parent is a regular file) where they
  // are not (root). Either way the hold's presence is UNKNOWN, not gone, so a
  // later boot id must not lapse the row.
  const lockedDir = join(DIR, "locked-hold-dir");
  mkdirSync(lockedDir, { recursive: true });
  writeFileSync(join(lockedDir, "reservation.json"), JSON.stringify({
    owner: "alex", reason: "", started_at: iso(at(13)), expires_at: iso(at(15)), allow: [], booking_id: b.id,
  }) + "\n");
  const parentFile = join(DIR, "hold-parent-is-a-file");
  writeFileSync(parentFile, "a regular file, so nothing inside it can be stat'ed\n");
  chmodSync(lockedDir, 0o000);
  try {
    let holdPath = join(lockedDir, "reservation.json");
    if (statCode(holdPath) !== "EACCES") holdPath = join(parentFile, "reservation.json");
    const code = statCode(holdPath);
    assert.ok(code && code !== "ENOENT", `the hold path errors with ${code}, not ENOENT`);
    const rows = listBookings({ now: at(13, 10), path: SCHEDULE, holdPath, bootId: "boot-b" });
    assert.equal(rows.find((row) => row.id === b.id).status, "active", "an uncertain hold does not lapse the booking");
    assert.equal(calendarRow(b.id).status, "active");
  } finally {
    chmodSync(lockedDir, 0o700);
  }
});