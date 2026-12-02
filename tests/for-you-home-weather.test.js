/**
 * For You's weather FALLS BACK TO THE HOME CITY.
 *
 * The owner can type a weather city in the customize form; when they have not, the gateway uses
 * the home location from `<CROW_HOME>/secrets/home-location.json` — the city only, never the
 * street, region or postal code, which are never handed to the geocoder or the forecast service.
 * A missing file is simply no chip; an unreadable one is one code-only warning line.
 *
 * What this suite pins, through `forYouContext` and its own seams (no network, no db):
 *   - a saved `settings.place` wins and the home file is never read;
 *   - with no place and the weather section on, a saved home city is geocoded by its CITY ALONE
 *     and that place's weather is the chip;
 *   - a postal-only home is no chip, and the geocoder is never called;
 *   - `{missing}` is null; `{fault}` is null plus exactly one "[for-you] home location unreadable:
 *     <code>" warning;
 *   - the weather section off reads nothing at all;
 *   - a second read of the same city does not geocode again (the place is kept in this process);
 *   - the real reader is what the default seam calls (a file written by the store round-trips into
 *     the geocoder's argument).
 */
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "for-you-home-weather-"));
process.env.CROW_DATA_DIR = dir;
const HOME = join(dir, "home");
process.env.CROW_HOME = HOME;
mkdirSync(HOME, { recursive: true });
delete process.env.CROW_DB_PATH;
process.env.CROW_DISABLE_INSTANCE_SYNC = "1";

const panel = await import("../servers/gateway/dashboard/panels/for-you.js");
const { normalizeSettings } = await import("../servers/gateway/for-you/settings.js");

const PLACE = Object.freeze({ name: "Exampletown", admin1: "State", country: "Country", lat: 1.5, lon: 2.5, unit: "celsius" });
const WX = Object.freeze({ temp: 21, code: 0, high: 25, low: 12, rain: 30, unit: "celsius" });
const SAVED_HOME = Object.freeze({
  location: { street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" },
});

const settingsWith = ({ weather = true, city = "", place = null } = {}) => {
  const s = normalizeSettings({ city, place });
  s.sections.weather = weather;
  return s;
};
const ctxFor = (settings) => panel.forYouContext(null, { settings, crowHome: HOME, now: Date.now(), tz: "UTC", lang: "en" });

/** Seams that record every call, answering with PLACE / WX and the given home-location result. */
function recordingSeams({ homeResult = SAVED_HOME, homeImpl = null } = {}) {
  const calls = { geocode: [], weather: [], home: [] };
  panel._setForYouSeamsForTest({
    geocode: async (...args) => { calls.geocode.push(args); return PLACE; },
    weather: async (...args) => { calls.weather.push(args); return WX; },
    home: (...args) => {
      calls.home.push(args);
      return homeImpl ? homeImpl(...args) : homeResult;
    },
    projects: async () => [],
    needsMe: async () => null,
  });
  return calls;
}

beforeEach(() => {
  panel._setForYouSeamsForTest({});
  panel._clearForYouHomePlaceCacheForTest?.();
});

after(() => {
  panel._setForYouSeamsForTest({});
  rmSync(dir, { recursive: true, force: true });
});

test("a saved place is used unchanged, and the home location is never read", async () => {
  const calls = recordingSeams();
  const wx = await ctxFor(settingsWith({ city: "Exampletown", place: PLACE })).weather();
  assert.deepEqual(wx, WX, "the chip is the saved place's weather");
  assert.equal(calls.home.length, 0, "the home file is not read at all");
  assert.equal(calls.geocode.length, 0, "and nothing is geocoded");
  assert.deepEqual(calls.weather, [[{ ...PLACE }]]);
});

test("with no place, the saved home city is geocoded by its city alone and its weather is the chip", async () => {
  const calls = recordingSeams();
  const wx = await ctxFor(settingsWith()).weather();
  assert.deepEqual(wx, WX);
  assert.equal(calls.home.length, 1, "the home location is read once");
  assert.deepEqual(calls.geocode, [["Exampletown"]], "the geocoder gets the city string and nothing else");
  assert.deepEqual(calls.weather, [[PLACE]], "the weather is the geocoded place's");
  // No part of the address other than the city reaches either seam.
  const seen = JSON.stringify([calls.geocode, calls.weather]);
  for (const part of ["123 Placeholder St", '"EX"', "00000"]) {
    assert.equal(seen.includes(part), false, "the address part never reaches a seam: " + part);
  }
});

test("a postal-only home is no chip, and the geocoder is never called", async () => {
  const calls = recordingSeams({ homeResult: { location: { street: "", city: "", region: "EX", postal: "00000" } } });
  assert.equal(await ctxFor(settingsWith()).weather(), null);
  assert.equal(calls.geocode.length, 0, "there is no city to geocode");
  assert.equal(calls.weather.length, 0);
});

test("{missing} is simply no chip", async () => {
  const calls = recordingSeams({ homeResult: { missing: true } });
  assert.equal(await ctxFor(settingsWith()).weather(), null);
  assert.equal(calls.home.length, 1);
  assert.equal(calls.geocode.length, 0);
  assert.equal(calls.weather.length, 0);
});

test("a fault is no chip, plus exactly one code-only warning line", async () => {
  const calls = recordingSeams({ homeResult: { fault: "dir_mode" } });
  const lines = [];
  const realWarn = console.warn;
  console.warn = (line) => { lines.push(String(line)); };
  try {
    assert.equal(await ctxFor(settingsWith()).weather(), null);
  } finally {
    console.warn = realWarn;
  }
  assert.deepEqual(lines, ["[for-you] home location unreadable: dir_mode"]);
  assert.equal(calls.geocode.length, 0);
  assert.equal(calls.weather.length, 0);
});

test("the weather section off reads nothing", async () => {
  const calls = recordingSeams();
  assert.equal(await ctxFor(settingsWith({ weather: false })).weather(), null);
  assert.equal(calls.home.length, 0, "no home read");
  assert.equal(calls.geocode.length, 0);
  assert.equal(calls.weather.length, 0);
});

test("a second call with the same city does not geocode again", async () => {
  const calls = recordingSeams();
  const ctx = ctxFor(settingsWith());
  assert.deepEqual(await ctx.weather(), WX);
  assert.deepEqual(await ctx.weather(), WX);
  assert.equal(calls.weather.length, 1, "one request reads the weather once, as before");
  assert.deepEqual(await ctxFor(settingsWith()).weather(), WX, "a second request");
  assert.equal(calls.geocode.length, 1, "the geocoded place is kept in this process, so the home city is not geocoded again");
  assert.equal(calls.weather.length, 2, "the weather itself is still read per request");
});

test("the default seam is the real store: a written home file reaches the geocoder as the city", async () => {
  const { writeHomeLocation } = await import("../servers/shared/home-location.js");
  mkdirSync(join(HOME, "secrets"), { recursive: true, mode: 0o700 });
  chmodSync(join(HOME, "secrets"), 0o700);
  writeHomeLocation({ crowHome: HOME }, {
    street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000",
  });
  const calls = { geocode: [], weather: [] };
  // Only the two network seams are replaced; the home read is the real one.
  panel._setForYouSeamsForTest({
    geocode: async (...args) => { calls.geocode.push(args); return PLACE; },
    weather: async (...args) => { calls.weather.push(args); return WX; },
  });
  panel._clearForYouHomePlaceCacheForTest?.();
  assert.deepEqual(await ctxFor(settingsWith()).weather(), WX);
  assert.deepEqual(calls.geocode, [["Exampletown"]]);
});