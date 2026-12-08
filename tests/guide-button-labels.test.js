/**
 * Backlog #89: a guide that names a button must name one that exists. The bot-builder guide once said
 * "Give to… with **Start right away**" (the button is "Start now") and "**Entregar a…** con
 * **Empezar ya**" (the buttons are "Dar a…" and "Empezar ahora"); nothing caught it.
 *
 * tests/helpers/guide-button-labels.mjs finds every bold label a guide presents as a control and
 * checks it against the UI's strings. A label that matches none must be listed, with a reason, in
 * tests/fixtures/guide-button-labels-known.json: a third-party screen, a bold phrase that is not a
 * control, or a known drift waiting on its fix. An entry that no longer matches anything fails too,
 * so a fix removes its entry and the list never goes stale.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unknownGuideLabels, uiStrings, labelExists, normLabel } from "./helpers/guide-button-labels.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KNOWN = JSON.parse(readFileSync(new URL("./fixtures/guide-button-labels-known.json", import.meta.url), "utf8")).known;
const key = (x) => `${x.file} | ${x.label}`;

test("every bold control label in the guides is a UI string, or is listed with a reason", async () => {
  const found = await unknownGuideLabels(ROOT);
  const known = new Set(KNOWN.map(key));
  const fresh = [...new Set(found.filter((x) => !known.has(key(x))).map((x) => `${x.file}:${x.line} **${x.label}**`))];
  assert.deepEqual(fresh, [], "these guide labels match no UI string. Name the real button, or list the label in " +
    "tests/fixtures/guide-button-labels-known.json with its reason");
  const still = new Set(found.map(key));
  const stale = KNOWN.filter((k) => !still.has(key(k))).map(key);
  assert.deepEqual(stale, [], "these known entries no longer occur: remove them from the fixture");
});

test("each known entry carries a kind and a reason", () => {
  for (const k of KNOWN) {
    assert.ok(["external", "not_a_control", "drift"].includes(k.kind), key(k));
    assert.ok(typeof k.reason === "string" && k.reason.trim(), key(k));
  }
});

test("the #199 drift is caught and the real buttons pass", async () => {
  const strings = await uiStrings(ROOT);
  const joined = "\u0000" + [...strings].join("\u0000") + "\u0000";
  for (const bad of ["Start right away", "Empezar ya", "Entregar a…"]) assert.equal(labelExists(bad, strings, joined), false, bad);
  for (const good of ["Start now", "Give to…", "Dar a…", "Empezar ahora", "Upload & Extract", "Not calibrated — Calibrate…"]) {
    assert.equal(labelExists(good, strings, joined), true, good);
  }
});

test("labels are compared without icons, quotes, case or trailing punctuation; a trailing … counts either way", () => {
  assert.equal(normLabel("👓 Play on Glasses"), "play on glasses");
  assert.equal(normLabel('"Allow my other Crow devices"'), "allow my other crow devices");
  assert.equal(normLabel("Give to..."), "give to…");
  assert.equal(normLabel("  Start   now. "), "start now");
});
