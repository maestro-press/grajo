/**
 * `isDocumentNavigation` / `isSameOriginNavigation` — the gate the two
 * side-effecting GETs sit behind (`GET /dashboard/make/open/:kind/:ref`,
 * `GET /dashboard/sso/launch`; servers/gateway/dashboard/index.js).
 *
 * The rule (same-origin.js):
 *   - Sec-Fetch-Mode, when present, must be `navigate` (never `cors` — which is
 *     what a fetch() sends, Turbo Drive's link visit included — and never
 *     `no-cors`, an <img>/<link>/<script> load).
 *   - Sec-Fetch-Dest, when present, must be `document`: the browser's own
 *     top-level page load. `empty` is REFUSED — it is what Chrome writes on a
 *     navigation a SERVICE WORKER re-fetched, and on an iframe navigation, so
 *     accepting it would let an injected `<iframe src="/dashboard/make/open/…">`
 *     (or `<a download>`) mark a tile seen or mint an SSO ticket. This is why
 *     Crow's worker never answers a dashboard navigation
 *     (servers/gateway/public/sw.js, the `/dashboard/` branch), which is what
 *     keeps a real click, `location.href` and `Page.navigate` at `document`.
 *     Every other dest (iframe, frame, embed, object, image, style, script…) is
 *     refused too.
 *   - A SPECULATIVE load — Sec-Purpose / X-Sec-Purpose / Purpose (any case, any
 *     list form) naming `prefetch` or `prerender` — is refused even when it is a
 *     navigate/document: Turbo's hover prefetch (`X-Sec-Purpose: prefetch`),
 *     Chrome Speculation Rules (`Sec-Purpose: prefetch;prerender`) and the legacy
 *     `Purpose: prefetch` all fire ahead of any click, and these GETs have side
 *     effects.
 *
 * Header objects only: no server, no DB.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDocumentNavigation, isSameOriginNavigation } from "../servers/gateway/dashboard/same-origin.js";

const HOST = { host: "127.0.0.1:3001" };
const NO_ENV = { env: {} };
const req = (headers) => ({ headers, protocol: "http" });

/** What a top-level document navigation sends (a link click / typed URL). */
const NAVIGATE_DOCUMENT = { ...HOST, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

const allow = (headers, why) => assert.equal(isDocumentNavigation(req(headers)), true, why);
const refuse = (headers, why) => assert.equal(isDocumentNavigation(req(headers)), false, why);

// ---- what passes ---------------------------------------------------------

test("a document navigation and a header-less client pass; a dest-empty navigation is refused", () => {
  allow(NAVIGATE_DOCUMENT, "navigate + document: a classic link click");
  refuse({ ...NAVIGATE_DOCUMENT, "sec-fetch-dest": "empty" },
    "navigate + empty: a request a service worker re-fetched, or an iframe navigation — never a top-level page load");
  allow(HOST, "no Sec-Fetch headers at all: curl, a CLI, an older browser");
  const { "sec-fetch-dest": _dest, ...noDest } = NAVIGATE_DOCUMENT;
  allow(noDest, "navigate with no dest: an older browser that sends the mode only");
});

test("the accepts are the same through isSameOriginNavigation (§ both rules)", () => {
  assert.equal(isSameOriginNavigation(req(NAVIGATE_DOCUMENT), NO_ENV), true);
  assert.equal(isSameOriginNavigation(req({ ...NAVIGATE_DOCUMENT, "sec-fetch-dest": "empty" }), NO_ENV), false,
    "dest empty is refused through the combined gate too");
  assert.equal(isSameOriginNavigation(req(HOST), NO_ENV), true, "no headers: a script on the box");
});

// ---- what is refused: the mode -------------------------------------------

test("a fetch (mode cors) is refused, with or without a dest", () => {
  refuse({ ...HOST, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
    "mode cors + dest empty: Turbo Drive's link visit is a fetch(), not a navigation");
  refuse({ ...HOST, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }, "mode cors alone is not a navigation");
});

test("a subresource load (mode no-cors) is refused", () => {
  for (const dest of ["image", "style", "script", "font"]) {
    refuse({ ...HOST, "sec-fetch-site": "same-origin", "sec-fetch-mode": "no-cors", "sec-fetch-dest": dest },
      `no-cors/${dest} is a subresource embed`);
  }
});

// ---- what is refused: the dest -------------------------------------------

test("only document is accepted as a dest", () => {
  for (const dest of ["empty", "iframe", "frame", "embed", "object", "image", "style", "script", "worker", "audio", "video", "manifest", "bogus"]) {
    refuse({ ...HOST, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": dest },
      `navigate/${dest} is not a top-level document`);
  }
});

// ---- what is refused: speculative loads ----------------------------------

test("a speculative load is refused, whatever header spells it", () => {
  refuse({ ...NAVIGATE_DOCUMENT, "x-sec-purpose": "prefetch" },
    "Turbo's hover prefetch (X-Sec-Purpose: prefetch) must not fire this GET");
  refuse({ ...NAVIGATE_DOCUMENT, "sec-purpose": "prefetch;prerender" },
    "Chrome Speculation Rules (Sec-Purpose: prefetch;prerender)");
  refuse({ ...NAVIGATE_DOCUMENT, "sec-purpose": "prefetch, prerender" }, "the list form");
  refuse({ ...NAVIGATE_DOCUMENT, purpose: "prefetch" }, "the legacy Purpose: prefetch");
  refuse({ ...NAVIGATE_DOCUMENT, purpose: "prerender" }, "the legacy Purpose: prerender");
  // Any case: header names (Express lower-cases them, a hand-built object may not) and values.
  refuse({ ...NAVIGATE_DOCUMENT, "Sec-Purpose": "Prefetch" }, "mixed-case header name and value");
  refuse({ ...NAVIGATE_DOCUMENT, "X-Sec-Purpose": "PREFETCH" }, "upper-case value");
});

test("a non-speculative Purpose value is not a refusal on its own", () => {
  allow({ ...NAVIGATE_DOCUMENT, "sec-purpose": "example-purpose" }, "an unknown purpose is not a prefetch");
});

// ---- what is refused: the origin rule (§ both rules) ---------------------

test("isSameOriginNavigation keeps the origin rule: a document navigation from elsewhere is refused", () => {
  for (const site of ["same-site", "cross-site"]) {
    assert.equal(
      isSameOriginNavigation(req({ ...NAVIGATE_DOCUMENT, "sec-fetch-site": site }), NO_ENV),
      false,
      `sec-fetch-site ${site} with navigate+document must still be refused`,
    );
  }
  assert.equal(
    isSameOriginNavigation(req({ ...NAVIGATE_DOCUMENT, origin: "https://evil.example" }), NO_ENV),
    false,
    "a foreign Origin with navigate+document is refused",
  );
  assert.equal(
    isSameOriginNavigation(req({ ...NAVIGATE_DOCUMENT, "x-sec-purpose": "prefetch" }), NO_ENV),
    false,
    "a speculative same-origin navigation is refused",
  );
  assert.equal(
    isSameOriginNavigation(req({ ...NAVIGATE_DOCUMENT, "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin" }), NO_ENV),
    false,
    "a same-origin dest-empty navigation is refused (an iframe's or a worker re-fetch's shape)",
  );
});

// ---- the coupling: Crow's service worker never answers a dashboard navigation ----

test("public/sw.js leaves every /dashboard navigation to the browser (so its dest stays document)", () => {
  // The gate above requires `dest: document`. A worker that re-fetches a
  // navigation turns it into `dest: empty`, which is refused — so the worker
  // must return before respondWith for a navigation, while subresource
  // requests keep the network-only path.
  const sw = readFileSync(new URL("../servers/gateway/public/sw.js", import.meta.url), "utf8");
  const branch = sw.slice(sw.indexOf('url.includes("/dashboard/")'));
  const navigateGuard = branch.indexOf('if (e.request.mode === "navigate") return;');
  const respondWith = branch.indexOf("e.respondWith(fetch(e.request));");
  assert.ok(navigateGuard > 0, "the /dashboard/ branch returns before responding to a navigation");
  assert.ok(respondWith > navigateGuard, "the navigate guard precedes the respondWith");
  // The start_url branch above it keeps its offline fallback (that page is not gated).
  assert.ok(sw.includes('path === "/dashboard" && e.request.mode === "navigate"'),
    "the /dashboard start_url navigation branch still answers, with its offline fallback");
  assert.match(sw, /self\.skipWaiting\(\)/, "install skips waiting so the new worker takes over");
  assert.match(sw, /self\.clients\.claim\(\)/, "activate claims the open tabs");
});