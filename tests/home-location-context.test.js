/**
 * The HOME LOCATION context line and the triggers that decide whether it is added at all.
 *
 * Spec §2 (I5): the trigger words are matched as whole words, case-insensitive, on the OWNER's own
 * words only — `near me`, `nearby`, `closest`, `nearest`, `around here`, `in my area`, `how far`,
 * `directions to`, `weather`, and `local`/`home` ONLY as `local news`, `local weather`,
 * `near home`, `from home` or `my home`. So "local model" and "home server" do not fire, and a
 * place word sitting inside another word ("nearbyness") does not either.
 *
 * Spec §2 + Q1(a): the line carries the city and ZIP, and the full address only when the owner's
 * words ask for distance or directions. Spec §4: with nothing saved (or a fault), the line asks
 * the owner once for a city or ZIP and never guesses a place.
 *
 * `homeContext` NEVER reads the file: callers pass what `readHomeLocation` returned, which is what
 * lets these tests use fixtures instead of a scratch Crow home.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  asksDistance, cityAndPostal, fullAddress, homeContext, mentionsPlace,
} from "../servers/shared/home-location.js";

/** The one fixture place this suite uses. */
const PLACE = Object.freeze({ street: "123 Placeholder St", city: "Exampletown", region: "EX", postal: "00000" });
const LOADED = Object.freeze({ location: PLACE });
const MISSING = Object.freeze({ missing: true });
const FAULT = Object.freeze({ fault: "file_mode" });

/** The three lines, exactly as the spec spells them. */
const FULL_LINE = "[Home] The owner's home location: 123 Placeholder St, Exampletown, EX 00000.";
const CITY_LINE = "[Home] The owner's home location: Exampletown, EX 00000.";
const NO_LINE = "[Home] No home location is saved. Ask the owner once for a city or ZIP; do not guess a place.";

/** Every phrase the spec's I5 list fires on, with the qualification the spec requires. */
const TRIGGERS = [
  "near me",
  "nearby",
  "closest",
  "nearest",
  "around here",
  "in my area",
  "how far",
  "directions to",
  "weather",
  "local news",
  "local weather",
  "near home",
  "from home",
  "my home",
];

// ─── mentionsPlace: the spec's list, whole words, case-insensitive ──────────

test("every phrase in the spec's I5 list fires, inside a sentence", () => {
  for (const phrase of TRIGGERS) {
    assert.equal(mentionsPlace(`could you tell me about ${phrase}?`), true, phrase);
  }
});

test("the plan's examples: a weather question about a place fires, a model or a server does not", () => {
  assert.equal(mentionsPlace("what's the weather near me"), true);
  assert.equal(mentionsPlace("local news"), true);
  assert.equal(mentionsPlace("local model"), false);
  assert.equal(mentionsPlace("home server"), false);
  assert.equal(mentionsPlace("nearbyness"), false);
});

test("`local` and `home` count only when qualified — never alone, never glued to another word", () => {
  for (const bare of ["local", "home", "what do you think about the local one", "I like my home"]) {
    // "my home" is a trigger; the others here are not.
    const expected = bare === "I like my home";
    assert.equal(mentionsPlace(bare), expected, bare);
  }
  for (const glued of ["locally sourced", "homemade bread", "homepage", "homework"]) {
    assert.equal(mentionsPlace(glued), false, glued);
  }
  for (const qualified of ["local news", "local weather", "near home", "from home", "my home"]) {
    assert.equal(mentionsPlace(qualified), true, qualified);
  }
});

test("matching is case-insensitive", () => {
  assert.equal(mentionsPlace("WHAT'S THE WEATHER NEAR ME"), true);
  assert.equal(mentionsPlace("Local News"), true);
  assert.equal(mentionsPlace("NEARBY"), true);
  assert.equal(mentionsPlace("Closest Coffee"), true);
});

test("any run of whitespace between the words matches", () => {
  assert.equal(mentionsPlace("NEAR   me"), true);
  assert.equal(mentionsPlace("near\tme"), true);
  assert.equal(mentionsPlace("  near \n me  "), true);
  assert.equal(mentionsPlace("around    here"), true);
  assert.equal(mentionsPlace("local\t\tnews"), true);
});

test("a place word inside another word never matches", () => {
  assert.equal(mentionsPlace("nearbyness"), false);
  assert.equal(mentionsPlace("anear me"), false);
  assert.equal(mentionsPlace("weatherman"), false);
  assert.equal(mentionsPlace("closestfriend"), false);
  assert.equal(mentionsPlace("nearestneighbour"), false);
});

test("a `[Crow]` line is stripped before matching: its words are not the owner's", () => {
  assert.equal(mentionsPlace("[Crow] the owner is nearby, ask about the closest one\nthanks, check the budget"), false);
  assert.equal(mentionsPlace("  [Crow] what's the weather?\ncan you check the budget"), false);
  // The owner's own words still fire, whatever the Crow lines say.
  assert.equal(mentionsPlace("[Crow] nothing about places here\nwhat's the weather"), true);
});

test("nothing to match: an empty or non-string text is not a place mention", () => {
  for (const value of ["", "   ", null, undefined, 42, {}, []]) {
    assert.equal(mentionsPlace(value), false, String(value));
  }
});

// ─── asksDistance: the four distance phrasings ─────────────────────────────

test("the four distance phrasings ask for distance", () => {
  for (const phrase of ["how far", "directions to", "distance to", "route to"]) {
    assert.equal(asksDistance(`can you tell me ${phrase} it`), true, phrase);
  }
});

test("distance phrasings match whole words, case-insensitively, across whitespace runs", () => {
  assert.equal(asksDistance("HOW FAR is the shop"), true);
  assert.equal(asksDistance("DIRECTIONS TO the shop"), true);
  assert.equal(asksDistance("Distance   To the shop"), true);
  assert.equal(asksDistance("route\tto the shop"), true);
  // Not whole words / not the phrase.
  assert.equal(asksDistance("distanced tomorrow"), false);
  assert.equal(asksDistance("the distance total"), false);
  assert.equal(asksDistance("reroute to the shop"), false);
  assert.equal(asksDistance("far"), false);
  assert.equal(asksDistance("directions"), false);
  assert.equal(asksDistance("nearby"), false);
  assert.equal(asksDistance("weather"), false);
});

test("asksDistance reads the owner's words only, too", () => {
  assert.equal(asksDistance("[Crow] how far is it?\nthanks"), false);
  assert.equal(asksDistance(""), false);
  assert.equal(asksDistance(null), false);
});

// ─── homeContext: which line, and only when a trigger fires ────────────────

test("a saved location, a place word in the owner's text: the city and ZIP, exactly", () => {
  assert.equal(homeContext(LOADED, "what's the weather near me"), CITY_LINE);
  assert.equal(homeContext(LOADED, "nearest bakery"), CITY_LINE);
  assert.equal(homeContext(LOADED, "local news please"), CITY_LINE);
  assert.equal(CITY_LINE, `[Home] The owner's home location: ${cityAndPostal(PLACE)}.`);
});

test("a distance or directions question gets the full address, exactly", () => {
  // Each of these carries an I5 trigger AND a distance word; the distance word decides the form.
  const texts = [
    "how far is the airport",
    "directions to the airport",
    "the nearest store: what is the distance to it",
    "is there a nearby cafe? and the route to it",
  ];
  for (const text of texts) {
    assert.equal(homeContext(LOADED, text), FULL_LINE, text);
  }
  assert.equal(FULL_LINE, `[Home] The owner's home location: ${fullAddress(PLACE)}.`);
});

test("no location saved: the spec's §4 line, and no fault code or guess in it", () => {
  assert.equal(homeContext(MISSING, "what's the weather near me"), NO_LINE);
  assert.equal(homeContext(FAULT, "what's the weather near me"), NO_LINE);
  // The caller logs the code; the line never carries it, and never carries a place.
  const line = homeContext({ fault: "file_mode" }, "nearby");
  assert.equal(line.includes("file_mode"), false);
  assert.equal(line.includes("Exampletown"), false);
  assert.equal(line, "[Home] No home location is saved. Ask the owner once for a city or ZIP; do not guess a place.");
});

test("no place word: no line at all, whatever the store says", () => {
  assert.equal(homeContext(LOADED, "summarise this email"), null);
  assert.equal(homeContext(MISSING, "summarise this email"), null);
  assert.equal(homeContext(FAULT, "summarise this email"), null);
  assert.equal(homeContext(LOADED, "the local model is slow"), null);
  assert.equal(homeContext(MISSING, ""), null);
  assert.equal(homeContext(LOADED, null), null);
});

test("a place word only in a `[Crow]` line: no line at all", () => {
  const text = "[Crow] the owner is nearby and asked what's closest\nthanks, can you check the budget";
  assert.equal(homeContext(LOADED, text), null);
  assert.equal(homeContext(MISSING, text), null);
});

test("a city-only location: what is there, with no stray commas", () => {
  const cityOnly = { location: { street: "", city: "Exampletown", region: "", postal: "" } };
  assert.equal(homeContext(cityOnly, "what's the weather near me"), "[Home] The owner's home location: Exampletown.");
  assert.equal(homeContext(cityOnly, "how far is the airport"), "[Home] The owner's home location: Exampletown.");
});

test("a ZIP-only location: the postal code, with no stray commas", () => {
  const postalOnly = { location: { street: "", city: "", region: "", postal: "00000" } };
  assert.equal(homeContext(postalOnly, "what's the weather near me"), "[Home] The owner's home location: 00000.");
  assert.equal(homeContext(postalOnly, "how far is the airport"), "[Home] The owner's home location: 00000.");
});

test("a city and ZIP with no region, and a street with only a postal: the joins stay clean", () => {
  assert.equal(
    homeContext({ location: { street: "", city: "Exampletown", region: "", postal: "00000" } }, "nearby"),
    "[Home] The owner's home location: Exampletown 00000.",
  );
  assert.equal(
    homeContext({ location: { street: "123 Placeholder St", city: "", region: "", postal: "00000" } }, "how far"),
    "[Home] The owner's home location: 123 Placeholder St, 00000.",
  );
});

test("a populated location is never shown in full unless the words ask for distance", () => {
  for (const text of TRIGGERS.filter((p) => !asksDistance(p))) {
    const line = homeContext(LOADED, `tell me about ${text}`);
    assert.equal(line, CITY_LINE, text);
    assert.equal(line.includes(PLACE.street), false, "the street stays out: " + text);
  }
});

test("`distance to` and `route to` are distance words but not I5 place triggers (the spec's list)", () => {
  // The spec's §2 I5 trigger list does not include these two, so a turn that only says
  // "distance to" gets NO line. This pins the spec as written, not a wider list.
  assert.equal(asksDistance("distance to the airport"), true);
  assert.equal(mentionsPlace("distance to the airport"), false);
  assert.equal(homeContext(LOADED, "distance to the airport"), null);
  assert.equal(asksDistance("route to the airport"), true);
  assert.equal(mentionsPlace("route to the airport"), false);
});

test("homeContext never reads the file and never edits what it was handed", () => {
  const result = { location: { ...PLACE } };
  const before = JSON.parse(JSON.stringify(result));
  assert.equal(homeContext(result, "what's the weather near me"), CITY_LINE);
  assert.deepEqual(result, before);
  // A hand-built result is all it needs — no crowHome, no scratch directory, no file.
  assert.equal(homeContext({ location: { city: "Exampletown", region: "EX", postal: "00000" } }, "nearby"), CITY_LINE);
});

test("a loaded result with no usable place is treated as nothing saved, never a half line", () => {
  assert.equal(
    homeContext({ location: { street: "", city: "", region: "", postal: "" } }, "nearby"),
    NO_LINE,
  );
});