// tests/box-schedule-v2.test.js
//
// Calendar v2 (PR 1 of the shared box calendar): the box registry, the new
// optional booking fields, weekly recurrence, per-box conflicts, and the
// file-format rollback rule (the file stays `version: 1`, every row is carried
// through untouched, so an older build still reads and rewrites it).
// Nothing here enforces anything new: activating another box's booking is
// refused, so it can never write this host's hold file.

process.env.TZ = "America/Chicago";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  book, listBookings, findGap, cancelBooking, approveBooking, activateBooking, listBoxes,
  BookingConflictError,
} from "../servers/gateway/box-schedule.js";

const DIR = mkdtempSync(join(tmpdir(), "box-schedule-v2-"));
const SCHEDULE = join(DIR, "box-schedule.json");
const HOLD = join(DIR, "box-reservation.json");
const BOXES = join(DIR, "boxes.json");
const LOCK = join(DIR, "crow-box-schedule.lock");
process.env.CROW_BOX_SCHEDULE_PATH = SCHEDULE;
process.env.CROW_BOX_RESERVATION_PATH = HOLD;

const BASE = Date.parse("2026-10-27T00:00:00Z");
const at = (h, m = 0) => BASE + h * 3_600_000 + m * 60_000;
const NOW = at(9);
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
const DAY = 86_400_000;
const opts = { path: SCHEDULE, holdPath: HOLD, now: NOW };

function fresh({ registry } = {}) {
  for (const p of [SCHEDULE, HOLD, LOCK, BOXES]) {
    try { unlinkSync(p); } catch (err) { if (!err || err.code !== "ENOENT") throw err; }
  }
  if (registry !== undefined) {
    writeFileSync(BOXES, typeof registry === "string" ? registry : JSON.stringify(registry));
  }
}
const REGISTRY = { boxes: [{ id: "box-b", label: "Second box", enforcement: "mirror" }] };
const file = () => JSON.parse(readFileSync(SCHEDULE, "utf8"));
const base = (extra = {}) => ({
  owner: "alice", kind: "window", start: at(10), minutes: 60, ...opts, ...extra,
});
const refuses = (fn, code) => assert.throws(fn, (err) => err.code === code, `expected ${code}`);

test("registry: local only when boxes.json is missing", () => {
  fresh();
  assert.deepEqual(listBoxes({ path: SCHEDULE }).map((b) => b.id), ["local"]);
});

test("registry: a valid file adds boxes after local", () => {
  fresh({ registry: REGISTRY });
  const boxes = listBoxes({ path: SCHEDULE });
  assert.deepEqual(boxes.map((b) => b.id), ["local", "box-b"]);
  assert.equal(boxes[0].enforcement, "local");
  assert.equal(boxes[1].label, "Second box");
});

test("registry: an invalid or unreadable file is ignored with one warning, calendar still books local", () => {
  const warnings = [];
  const orig = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    for (const bad of [
      "{not json",
      JSON.stringify({ nope: 1 }),
      JSON.stringify({ boxes: [{ id: "Bad_ID", enforcement: "mirror" }] }),
      JSON.stringify({ boxes: [{ id: "local", enforcement: "mirror" }] }),
      JSON.stringify({ boxes: [{ id: "a", enforcement: "mirror" }, { id: "a", enforcement: "mirror" }] }),
      JSON.stringify({ boxes: [{ id: "a", enforcement: "local" }] }),
    ]) {
      fresh({ registry: bad });
      assert.deepEqual(listBoxes({ path: SCHEDULE }).map((b) => b.id), ["local"], bad);
      listBoxes({ path: SCHEDULE }); // a second read does not warn again
      assert.equal(book(base()).box, "local");
      fresh();
    }
  } finally {
    console.warn = orig;
  }
  assert.equal(warnings.length, 6, warnings.join("\n"));
});

test("booking: box defaults to local; an unknown or malformed box is refused", () => {
  fresh({ registry: REGISTRY });
  const b = book(base());
  assert.equal(b.box, "local");
  assert.equal(b.boxes, undefined);
  refuses(() => book(base({ box: "box-z", start: at(12) })), "bad_booking");
  refuses(() => book(base({ box: "Box B", start: at(12) })), "bad_booking");
  assert.equal(book(base({ box: "box-b", start: at(12) })).box, "box-b");
});

test("booking: boxes[] sets box to the first; a disagreeing box is refused", () => {
  fresh({ registry: REGISTRY });
  const b = book(base({ boxes: ["box-b", "local"] }));
  assert.equal(b.box, "box-b");
  assert.deepEqual(b.boxes, ["box-b", "local"]);
  refuses(() => book(base({ boxes: ["box-b", "local"], box: "local", start: at(20) })), "bad_booking");
  refuses(() => book(base({ boxes: ["local", "local"], start: at(20) })), "bad_booking");
  refuses(() => book(base({ boxes: [], start: at(20) })), "bad_booking");
});

test("fields: all v2 fields are stored trimmed and normalised", () => {
  fresh();
  const b = book(base({
    prod_impact: "degraded",
    prod_note: "  35b evicted  ",
    ci_pause: true,
    attended: false,
    deadman: { unit: " run-x.timer ", fires_at: "2026-10-27T14:00:00-05:00", restores: " start the 35b " },
    gates: [{ text: " disk free " }, { text: "c6 restored", state: "met" }],
    keys: ["unit:a", "b.c-d_e"],
    notes: "line one\nline two",
    requested_by: " lane-c ",
  }));
  assert.equal(b.prod_impact, "degraded");
  assert.equal(b.prod_note, "35b evicted");
  assert.equal(b.ci_pause, true);
  assert.equal(b.attended, false);
  assert.deepEqual(b.deadman, { unit: "run-x.timer", fires_at: "2026-10-27T19:00:00.000Z", restores: "start the 35b" });
  assert.deepEqual(b.gates, [{ text: "disk free", state: "pending" }, { text: "c6 restored", state: "met" }]);
  assert.deepEqual(b.keys, ["unit:a", "b.c-d_e"]);
  assert.equal(b.notes, "line one\nline two");
  assert.equal(b.requested_by, "lane-c");
  assert.deepEqual(file().bookings[0].deadman, b.deadman);
});

test("fields: prod_impact absent stays absent (a legacy row is unknown, not none)", () => {
  fresh();
  assert.equal("prod_impact" in book(base()), false);
  assert.equal(book(base({ prod_impact: "none", start: at(12) })).prod_impact, "none");
});

test("fields: degraded or down needs a deadman (deadman_required); none does not", () => {
  fresh();
  refuses(() => book(base({ prod_impact: "degraded" })), "deadman_required");
  refuses(() => book(base({ prod_impact: "down" })), "deadman_required");
  assert.equal(listBookings({ path: SCHEDULE, now: NOW }).length, 0);
  const dm = { unit: "u.timer", fires_at: "2026-10-27T20:00:00Z", restores: "restore" };
  assert.equal(book(base({ prod_impact: "down", deadman: dm })).prod_impact, "down");
  refuses(() => book(base({ prod_impact: "bogus", start: at(14) })), "bad_booking");
});

test("fields: a deadman must be complete with a parseable time", () => {
  fresh();
  const good = { unit: "u", fires_at: "2026-10-27T20:00:00Z", restores: "r" };
  for (const bad of [
    { ...good, unit: "" }, { ...good, restores: undefined }, { ...good, fires_at: "later" },
    { ...good, unit: "x".repeat(121) }, { ...good, restores: "x".repeat(201) }, "string",
  ]) refuses(() => book(base({ deadman: bad })), "bad_booking");
});

test("fields: bad keys, long strings and bad types are refused", () => {
  fresh();
  for (const extra of [
    { keys: ["has space"] }, { keys: ["x".repeat(81)] }, { keys: [""] }, { keys: [5] },
    { keys: Array.from({ length: 65 }, (_, i) => `k${i}`) },
    { prod_note: "x".repeat(201) }, { notes: "x".repeat(4001) }, { requested_by: "x".repeat(81) },
    { ci_pause: "yes" }, { attended: 1 },
    { gates: [{ text: "x".repeat(201) }] }, { gates: [{ text: "a", state: "maybe" }] }, { gates: [{}] },
  ]) refuses(() => book(base(extra)), "bad_booking");
  assert.equal(listBookings({ path: SCHEDULE, now: NOW }).length, 0);
});

test("fields: control characters are refused (newline only in notes)", () => {
  fresh();
  for (const extra of [
    { prod_note: "a\u0000b" }, { prod_note: "a\nb" }, { requested_by: "a\tb" }, { notes: "a\u001bb" },
    { notes: "a\u0085b" }, { gates: [{ text: "a\nb" }] }, { deadman: { unit: "a\u007fb", fires_at: "2026-10-27T20:00:00Z", restores: "r" } },
  ]) refuses(() => book(base(extra)), "bad_booking");
  assert.equal(book(base({ notes: "ok\n\tfine" })).notes, "ok\n\tfine");
});

test("kind: automation is accepted", () => {
  fresh();
  assert.equal(book(base({ kind: "automation", daily: "02:15-04:15", start: undefined, minutes: undefined })).kind, "automation");
  refuses(() => book(base({ kind: "nope" })), "bad_booking");
});

test("weekly: validation, normalisation and exactly-one-of daily/weekly", () => {
  fresh();
  const w = (weekly, extra = {}) => book({ owner: "a", kind: "automation", weekly, ...opts, ...extra });
  for (const bad of ["Mon 19:00", "Funday 19:00-21:00", "Mon,Mon 19:00-21:00", "19:00-21:00", "Mon 25:00-26:00", ""]) {
    if (bad === "") continue;
    refuses(() => w(bad), "bad_booking");
  }
  refuses(() => w("Mon 19:00-21:00", { daily: "01:00-02:00" }), "bad_booking");
  const series = w("wed, mon 9:00 - 10:30");
  assert.equal(series.recur.weekly, "Mon,Wed 09:00-10:30");
  assert.equal(series.end, null);
});

test("weekly: occurrences expand on the named days with <id>@date ids", () => {
  fresh();
  // NOW is Tue 2026-10-27 04:00 local.
  const s = book({ owner: "a", kind: "automation", weekly: "Mon,Wed 19:00-21:00", ...opts });
  const list = listBookings({ from: NOW, to: NOW + 14 * DAY, path: SCHEDULE, now: NOW });
  assert.deepEqual(list.map((e) => e.id), [
    `${s.id}@2026-10-28`, `${s.id}@2026-11-02`, `${s.id}@2026-11-04`, `${s.id}@2026-11-09`,
  ]);
  assert.equal(new Date(list[0].start).getTime(), local(2026, 10, 28, 19));
  assert.equal(new Date(list[0].end).getTime(), local(2026, 10, 28, 21));
  assert.equal(list[0].series_id, s.id);
});

test("weekly: until ends the series; the row end is its last occurrence", () => {
  fresh();
  const s = book({ owner: "a", kind: "automation", weekly: "Mon,Wed 19:00-21:00", until: "2026-11-03", ...opts });
  const list = listBookings({ from: NOW, to: NOW + 30 * DAY, path: SCHEDULE, now: NOW });
  assert.deepEqual(list.map((e) => e.id), [`${s.id}@2026-10-28`, `${s.id}@2026-11-02`]);
  assert.equal(new Date(s.end).getTime(), local(2026, 11, 2, 21));
  refuses(() => book({ owner: "a", kind: "automation", weekly: "Fri 19:00-21:00", until: "2026-10-27", ...opts }), "bad_booking");
});

test("weekly: a DST week keeps its wall-clock time (spring forward 2026-03-08)", () => {
  fresh();
  const now = local(2026, 3, 1, 12);
  const s = book({ owner: "a", kind: "automation", weekly: "Sat,Mon 19:00-21:00", path: SCHEDULE, holdPath: HOLD, now });
  const list = listBookings({ from: now, to: local(2026, 3, 12), path: SCHEDULE, now });
  assert.deepEqual(list.map((e) => e.id), [
    `${s.id}@2026-03-02`, `${s.id}@2026-03-07`, `${s.id}@2026-03-09`,
  ]);
  for (const e of list) {
    assert.equal(new Date(e.start).getHours(), 19);
    assert.equal(new Date(e.end).getHours(), 21);
  }
  // 03-07 -> 03-09 straddles the change: 48 h of calendar is 47 h of clock.
  assert.equal(Date.parse(list[2].start) - Date.parse(list[1].start), 2 * DAY - 3_600_000);
});

test("weekly: a cancelled occurrence leaves the others; a day the series skips is not found", () => {
  fresh();
  const s = book({ owner: "a", kind: "automation", weekly: "Mon 19:00-21:00", ...opts });
  const occ = `${s.id}@2026-11-02`;
  cancelBooking(occ, { owner: "a", path: SCHEDULE, now: NOW });
  const list = listBookings({ from: NOW, to: NOW + 20 * DAY, path: SCHEDULE, now: NOW });
  assert.equal(list.find((e) => e.id === occ).status, "cancelled");
  assert.equal(list.find((e) => e.id === `${s.id}@2026-11-09`).status, "booked");
  refuses(() => cancelBooking(`${s.id}@2026-11-03`, { owner: "a", path: SCHEDULE, now: NOW }), "booking_not_found");
});

test("conflicts are per box: same time on different boxes is fine", () => {
  fresh({ registry: REGISTRY });
  book(base());
  assert.equal(book(base({ box: "box-b" })).box, "box-b");
  assert.throws(() => book(base({ owner: "bob" })), BookingConflictError);
  assert.throws(() => book(base({ owner: "bob", box: "box-b" })), BookingConflictError);
});

test("conflicts: a legacy row (no box) is local; a legacy hold occupies local only", () => {
  fresh({ registry: REGISTRY });
  writeFileSync(SCHEDULE, JSON.stringify({ version: 1, bookings: [{
    id: "bk_legacy", owner: "old", kind: "window", mode: "exclusive", start: new Date(at(10)).toISOString(),
    end: new Date(at(11)).toISOString(), reason: "", allow: [], evict: [], approval: { state: "not_needed" },
    status: "booked", created_by: "old", created_at: new Date(NOW).toISOString(),
  }] }));
  assert.throws(() => book(base()), BookingConflictError);
  assert.equal(book(base({ box: "box-b" })).box, "box-b");
  writeFileSync(HOLD, JSON.stringify({
    owner: "legacy-writer", started_at: new Date(at(12)).toISOString(), expires_at: new Date(at(13)).toISOString(),
  }));
  assert.throws(() => book(base({ start: at(12) })), BookingConflictError);
  assert.equal(book(base({ box: "box-b", start: at(12) })).box, "box-b");
});

test("conflicts: boxes[] conflicts when ANY of its boxes overlaps", () => {
  fresh({ registry: REGISTRY });
  book(base({ box: "box-b" }));
  assert.throws(() => book(base({ owner: "bob", boxes: ["local", "box-b"] })), BookingConflictError);
  // adjacent is fine
  assert.ok(book(base({ owner: "bob", boxes: ["local", "box-b"], start: at(11) })));
  // and a two-box row blocks each of its boxes
  assert.throws(() => book(base({ owner: "cy", box: "box-b", start: at(11, 30) })), BookingConflictError);
  assert.throws(() => book(base({ owner: "cy", start: at(11, 30) })), BookingConflictError);
});

test("conflicts: a weekly series conflicts per box too", () => {
  fresh({ registry: REGISTRY });
  book({ owner: "a", kind: "automation", weekly: "Wed 04:00-06:00", box: "box-b", ...opts });
  // Wed 2026-10-28 04:00-06:00 local
  const wed = local(2026, 10, 28, 4, 30);
  assert.throws(() => book(base({ box: "box-b", start: wed })), BookingConflictError);
  assert.equal(book(base({ start: wed })).box, "local");
});

test("gaps and lists take a box filter (gap defaults to local, list to all)", () => {
  fresh({ registry: REGISTRY });
  book(base({ start: at(10), minutes: 120 }));
  const b2 = book(base({ box: "box-b", start: at(10), minutes: 300 }));
  assert.equal(findGap({ minutes: 60, after: at(10), path: SCHEDULE, holdPath: HOLD, now: NOW }), at(12));
  assert.equal(findGap({ minutes: 60, after: at(10), box: "box-b", path: SCHEDULE, holdPath: HOLD, now: NOW }), at(15));
  const range = { from: at(0), to: at(24), path: SCHEDULE, now: NOW };
  assert.equal(listBookings(range).length, 2);
  assert.deepEqual(listBookings({ ...range, box: "box-b" }).map((e) => e.id), [b2.id]);
  assert.equal(listBookings({ ...range, box: "local" }).length, 1);
  // asap on a box lands in that box's gap
  assert.equal(book(base({ owner: "z", start: "asap", box: "box-b", minutes: 30, now: at(10) })).start, new Date(at(15)).toISOString());
});

test("a multi-box asap needs a gap free on every box", () => {
  fresh({ registry: REGISTRY });
  book(base({ start: at(10), minutes: 60 }));
  book(base({ box: "box-b", start: at(11), minutes: 60 }));
  const got = book(base({ owner: "z", start: "asap", boxes: ["local", "box-b"], minutes: 30, now: at(10) }));
  assert.equal(got.start, new Date(at(12)).toISOString());
});

test("activation of another box's booking is refused and never writes the hold", () => {
  fresh({ registry: REGISTRY });
  const b = book(base({ box: "box-b", start: at(9), minutes: 120 }));
  refuses(() => activateBooking(b.id, { owner: "alice", ...opts }), "box_not_local");
  const two = book(base({ owner: "bob", boxes: ["local", "box-b"], start: at(12) }));
  refuses(() => activateBooking(two.id, { owner: "bob", ...opts, now: at(12, 5) }), "box_not_local");
  assert.throws(() => readFileSync(HOLD, "utf8"), { code: "ENOENT" });
  // a local booking still activates
  const loc = book(base({ owner: "carl", start: at(14), minutes: 60 }));
  assert.equal(activateBooking(loc.id, { owner: "carl", ...opts, now: at(14, 5) }).booking_id, loc.id);
});

test("approval re-check is per box", () => {
  fresh({ registry: REGISTRY });
  const pending = book(base({ owner: "p", box: "box-b", needs_approval: true }));
  book(base({ owner: "q" })); // same time, local: no clash with the pending row
  assert.equal(approveBooking(pending.id, { path: SCHEDULE, holdPath: HOLD, now: NOW }).approval.state, "approved");
});

// --- File format / rollback safety ----------------------------------------

test("rollback: new fields keep the file at version 1 with only {version, bookings}", () => {
  fresh({ registry: REGISTRY });
  book(base({ box: "box-b", prod_impact: "none", gates: [{ text: "g" }], keys: ["k"] }));
  book({ owner: "a", kind: "automation", weekly: "Mon 19:00-21:00", ...opts });
  const raw = file();
  assert.equal(raw.version, 1);
  assert.deepEqual(Object.keys(raw).sort(), ["bookings", "version"]);
  assert.equal(raw.bookings.length, 2);
});

test("rollback: a legacy v1 file round-trips unchanged where untouched, unknown fields included", () => {
  fresh();
  const legacy = {
    id: "bk_legacy", owner: "old", kind: "window", mode: "exclusive", start: new Date(at(10)).toISOString(),
    end: new Date(at(11)).toISOString(), reason: "r", allow: ["p"], evict: [], approval: { state: "not_needed" },
    status: "booked", created_by: "old", created_at: new Date(NOW).toISOString(),
    future_unknown_field: { nested: [1, 2, 3] },
  };
  writeFileSync(SCHEDULE, JSON.stringify({ version: 1, bookings: [legacy] }));
  book(base({ start: at(12) }));
  assert.deepEqual(file().bookings[0], legacy);
  cancelBooking(file().bookings[1].id, { owner: "alice", path: SCHEDULE, now: NOW });
  assert.deepEqual(file().bookings[0], legacy);
});

test("rollback: today's reader path (list, approve, cancel, rewrite) carries v2 fields through untouched", () => {
  fresh({ registry: REGISTRY });
  const v2 = book(base({
    box: "box-b", needs_approval: true, prod_impact: "down", prod_note: "n", ci_pause: true, attended: true,
    deadman: { unit: "u", fires_at: "2026-10-27T20:00:00Z", restores: "r" },
    gates: [{ text: "g", state: "failed" }], keys: ["a:b"], notes: "x", requested_by: "me",
  }));
  const before = file().bookings[0];
  // read by the existing listBookings, with the new fields visible
  const seen = listBookings({ from: at(0), to: at(24), path: SCHEDULE, now: NOW })[0];
  for (const k of ["box", "prod_impact", "prod_note", "ci_pause", "attended", "deadman", "gates", "keys", "notes", "requested_by"]) {
    assert.deepEqual(seen[k], before[k], k);
  }
  // another write (a second booking, then a cancel of it) rewrites the file
  const other = book(base({ owner: "z", start: at(14) }));
  cancelBooking(other.id, { owner: "z", path: SCHEDULE, now: NOW });
  const after = file().bookings.find((b) => b.id === v2.id);
  assert.deepEqual(after, before);
  assert.equal(file().version, 1);
});
