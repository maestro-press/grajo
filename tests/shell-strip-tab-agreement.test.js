/**
 * The strip's pill and the tab bar's lit tab name the SAME page, for every panel (build #102 §2c).
 * TAB_OF says which tab a panel lights; STRIP_OF says where the page sits in the swipe strip. Two
 * tables over one rule, so a panel the tab bar marks Board must read as Board on the strip too —
 * never Chat, and never a strip id the strip does not hold (which would draw no strip at all).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { STRIP_OF, TAB_OF } from "../servers/gateway/dashboard/shell/request.js";
import { STRIP_ORDER } from "../servers/gateway/dashboard/shell/chrome.js";

test("every panel on the strip reads as the tab it lights", () => {
  for (const [panel, tab] of Object.entries(TAB_OF)) {
    assert.ok(panel in STRIP_OF, `${panel}: a page that lights a tab is on the strip too`);
    assert.equal(STRIP_OF[panel], tab, `${panel}: the strip's current page is the lit tab`);
  }
});

test("every strip page a panel names is a page the strip actually holds", () => {
  for (const [panel, strip] of Object.entries(STRIP_OF)) {
    assert.ok(STRIP_ORDER.includes(strip), `${panel}: "${strip}" is not one of ${STRIP_ORDER.join(", ")}`);
  }
});

test("the two pages without a tab are the only strip pages TAB_OF does not mark", () => {
  const tabless = Object.keys(STRIP_OF).filter((p) => !(p in TAB_OF)).sort();
  assert.deepEqual(tabless, ["for-you", "widgets"]);
  // Widgets and For You are pages in their own right, not stand-ins for a tab.
  for (const p of tabless) assert.equal(STRIP_OF[p], p);
});